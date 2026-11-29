---
description: "附件 seam：内容寻址的图片与文件引用、标准 base64 准入、媒体类型与大小校验，以及 ctx.attachments 服务定义。"
kind: "package-reference"
---

# @new-harness/attachment

[English](README.md) | 中文

## 概述

`@new-harness/attachment` 定义附件 seam：一个 `ImageAttachmentRef` 或 `FileAttachmentRef`（id、媒体类型、字节数、sha256 组成的纯 JSON 对象，文件还要求展示名），以及注册为 `ctx.attachments` 的抽象 `AttachmentService`。`put()` 校验 base64 图片，`putFile()` 校验 base64 非图片文件；两者都算摘要并把字节交给 provider 的存储。`read()` / `readFile()` 取回字节，`has()` 回答图片引用是否还能解析。本包不碰磁盘、网络或密钥。它的职责是让消息与 record 日志带引用而不是 base64，而 adapter 仍然从请求组装层拿到内联图片字节。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

挂一个 provider（例如 `@new-harness/attachment-local`），然后通过 `ctx.attachments` 调用：

```text
import { AttachmentService, AttachmentError } from '@new-harness/attachment'
import type { FileAttachmentRef, ImageAttachmentRef } from '@new-harness/attachment'

const ref: ImageAttachmentRef = await ctx.attachments.put({
  mediaType: 'image/png',
  data: 'iVBORw0KGgo=', // 标准 base64，不带 data: 前缀
  name: 'cat.png',
})

await ctx.attachments.has(ref) // provider 仍持有字节时为 true
const stored = await ctx.attachments.read(ref) // { mediaType, data }

// 非图片文件走同一套内容寻址存储，没有图片白名单。
const file: FileAttachmentRef = await ctx.attachments.putFile({
  mediaType: 'text/plain',
  data: 'aGVsbG8=',
  name: 'notes.txt',
})
const fileBytes = await ctx.attachments.readFile(file) // { mediaType, data }
```

provider 实现五个存储方法：

```text
class MyAttachments extends AttachmentService {
  protected async store(ref: ImageAttachmentRef, bytes: Uint8Array): Promise<void> { /* ... */ }
  async read(ref: ImageAttachmentRef): Promise<StoredImage> { /* ... */ }
  async has(ref: ImageAttachmentRef): Promise<boolean> { /* ... */ }
  protected async storeFile(ref: FileAttachmentRef, bytes: Uint8Array): Promise<void> { /* ... */ }
  async readFile(ref: FileAttachmentRef): Promise<StoredFile> { /* ... */ }
}
// new MyAttachments(ctx) 注册 ctx.attachments
```

`put()` 抛带稳定 `code` 的 `AttachmentError`：`UNSUPPORTED_MEDIA_TYPE`、`INVALID_BASE64`、`EMPTY_IMAGE`、`TOO_LARGE`。`putFile()` 另有 `EMPTY_FILE` 与 `INVALID_FILE`，媒体类型不是 `type/subtype` 形状时同样报 `UNSUPPORTED_MEDIA_TYPE`；空字节与超过 `maxFileBytes`（缺省 25 MiB）也会被拒绝。provider 可以在总量配额将超时自己抛 `QUOTA_EXCEEDED`。`sha256` 不是 64 位小写十六进制的引用会在构造任何路径前被 `refSha256()` 拒绝。

`put()` 还会从文件头读出像素宽高，作为可选的 `width`/`height` 记进引用。`estimateImageTokens(ref)` 把尺寸换算成请求预算的估算值：`ceil(width / 512) * ceil(height / 512) * 85` token（一块 512×512 计 85 token，取 OpenAI 低细节图的数量级）。引用没有可用尺寸时返回 `undefined`，调用方回落到按字节计。

`estimateImageTokensFor(providerId, ref, options?)` 在同一份尺寸上按 provider 选择口径：

| `providerId` | 估算 |
|---|---|
| `openai`、`deepseek` | low detail 固定 85；high detail `85 + 170 × ceil(w/512) × ceil(h/512)`（缺省取 high，贴近端点 auto/high 的默认行为） |
| `anthropic` | `ceil(w × h / 750)` |
| 其它 | 通用回落：512×512 分块 × 85 |

```text
const ref = await ctx.attachments.put({ mediaType: 'image/png', data })
ref.width   // 头部解析成功时是 640，否则 undefined
ref.height  // 480
estimateImageTokens(ref)                     // 通用：2 列 × 1 行 = 170
estimateImageTokensFor('openai', ref)        // high detail：85 + 170 × 2 = 425
estimateImageTokensFor('anthropic', ref)     // ceil(640 × 480 / 750) = 410
```

这些是**本地预算的启发式估算，不是 provider 的精确计费**：账单仍以 provider 返回的 `usage` 为准。数值只决定 `@new-harness/loop` 的 `imageTokenBudget` 保留哪些图片；引用没有可用尺寸时 `estimateImageTokensFor` 返回 `undefined`，loop 回落到 `imageBytesBudget`。

## 理解实现

`AttachmentService` 拥有校验、摘要与引用形状；provider 只负责持久化与读回字节。图片接受的媒体类型是 `image/png`、`image/jpeg`、`image/webp`、`image/gif`；默认上限 10 MiB，provider 可以通过构造函数给更小的 `maxBytes`。文件的媒体类型只要求符合 `type/subtype`（大小写归一为小写）；默认上限 25 MiB，可用 `maxFileBytes` 覆盖。两个入口都解码标准 base64（长度是 4 的倍数、填充只在末尾），拒绝空输入，对解码后的字节算 sha256，并让 `id` 等于该摘要。校验发生在写入之前，被拒绝的附件不会落任何东西。

图片尺寸来自 `imageDimensions(bytes)`，只读文件头——PNG 的 `IHDR`、GIF 的逻辑屏幕、WebP 的 `VP8X`/`VP8`/`VP8L`，以及 JPEG 的第一个 `SOFn` 段。头部被截断、格式不认识或宽高非正时不带 `width`/`height`；这从不阻断写入，后续流程按「尺寸未知」处理。这里不解码像素，所以头部合法、内容坏掉的图片仍和以前一样被收下。

引用刻意既不含路径也不含 URL：`id` 是不透明内容地址，所有读取方都必须走 `read()` / `readFile()`（或 provider 的路径解析）。`imageExtension()` 把图片媒体类型映射到 `.png` / `.jpg` / `.webp` / `.gif`；`fileExtension()` 把文件媒体类型映射到稳定扩展名——常见类型走固定表（`text/plain` → `.txt`、`application/pdf` → `.pdf`），其余按归一的 subtype 生成。provider 用它挑文件名，因此同一引用总解析到同一路径。

## 进一步探索

- [`@new-harness/attachment-local`](../attachment-local/README.zh.md)——本地 provider：`<home>/attachments/<sha256>.<ext>`、原子写、读时核对摘要、总量配额与显式 GC。
- [`@new-harness/llm`](../../core/llm/README.zh.md)——`ImageBlock` 携带附件引用或内联字节；`FileBlock` 只携带文件引用。
- [`@new-harness/record`](../../core/record/README.zh.md)——`appendUserMessage()` 把内联图片归一成引用，并校验文件引用。
- [`@new-harness/loop`](../../agent/loop/README.zh.md)——`buildRequest()` 把图片引用解析成内联字节，把文件块映射成 `[file <name>]` 文本。

## 模型体验

### 模型看到什么

模型看不到图片引用：loop 在 adapter 映射请求之前，把附件引用解析成内联 base64（超出每请求图片预算时解析成文本占位）。文件引用从不变成提示词里的字节：loop 与 adapter 都把它映射成 `[file <name|id>]`。日志里只留引用。

### Token 影响

引用本身不增加提示词文本，它们只是元数据。图片字节只在请求里到达 provider，计费以 provider 报告的 `usage` 为准；`estimateImageTokens()` / `estimateImageTokensFor()` 只是 loop 本地的 provider-aware 预算启发式——通用 512×512 分块 × 85、OpenAI 兼容 low/high、Anthropic 像素 / 750——不是账单。文件不参与图片预算统计。

### KV Cache 影响

无。服务不持有提示词状态。

## 已知限制与延期工作

- **光栅图与不透明文件。** 音频/视频没有专门处理：作为文件上传，模型只看到文本占位，不会变成原生媒体。媒体类型由调用方声明，不从字节嗅探。
- **只解析头部尺寸。** `put()` 从 PNG/GIF/WebP/JPEG 头读出 `width`/`height` 记进引用，仍不解码像素：头部合法但内容坏掉的图片会被收下，读不出头部的图片则不带尺寸。
- **seam 本身没有 offload 预算。** 按请求的图片预算（token 优先、字节兜底）与它们的 `[image omitted: …]` 占位由 `@new-harness/loop` 施加；本包只存取字节，既不统计也不丢弃图片。
- **seam 本身没有保留策略。** 内容寻址的字节会一直在，直到 provider 删掉它们；seam 没有列表、GC 或引用计数。`@new-harness/attachment-local` 实现了 `gc()` 与总量配额，但不会自动执行。
- **整段解码。** `put()` / `putFile()` 把完整 base64 字符串与解码缓冲读进内存，不流式处理。
- **本包不提供 UI 上传。** 上传路由在 `@new-harness/host-api`；本包只定义存储契约。

## 开发备注

这个 seam 让 `llm`、`record`、`loop` 在没有存储后端依赖的情况下对同一个可序列化附件形状达成一致。`id = sha256` 是有意的简化：去重与损坏校验因此免费；以后的 provider 可以加一个独立的不透明 id，而不改变日志形状。文件复用同一形状，把可选的 `width`/`height` 换成必需的 `name`——模型与下载都只需要一个稳定标签。
