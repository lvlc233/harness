---
description: "图片附件 seam：内容寻址引用、标准 base64 准入、媒体类型与大小校验，以及 ctx.attachments 服务定义。"
kind: "package-reference"
---

# @new-harness/attachment

[English](README.md) | 中文

## 概述

`@new-harness/attachment` 定义图片附件 seam：一个 `ImageAttachmentRef`（id、媒体类型、字节数、sha256 与可选展示名组成的纯 JSON 对象），以及注册为 `ctx.attachments` 的抽象 `AttachmentService`。`put()` 校验 base64 图片、算摘要，把字节交给 provider 的存储；`read()` 取回字节；`has()` 回答引用是否还能解析。本包不碰磁盘、网络或密钥。它的职责是让消息与 record 日志带引用而不是 base64，而 adapter 仍然从请求组装层拿到内联字节。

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
import type { ImageAttachmentRef } from '@new-harness/attachment'

const ref: ImageAttachmentRef = await ctx.attachments.put({
  mediaType: 'image/png',
  data: 'iVBORw0KGgo=', // 标准 base64，不带 data: 前缀
  name: 'cat.png',
})

await ctx.attachments.has(ref) // provider 仍持有字节时为 true
const stored = await ctx.attachments.read(ref) // { mediaType, data }
```

provider 实现三个存储方法：

```text
class MyAttachments extends AttachmentService {
  protected async store(ref: ImageAttachmentRef, bytes: Uint8Array): Promise<void> { /* ... */ }
  async read(ref: ImageAttachmentRef): Promise<StoredImage> { /* ... */ }
  async has(ref: ImageAttachmentRef): Promise<boolean> { /* ... */ }
}
// new MyAttachments(ctx) 注册 ctx.attachments
```

`put()` 抛带稳定 `code` 的 `AttachmentError`：`UNSUPPORTED_MEDIA_TYPE`、`INVALID_BASE64`、`EMPTY_IMAGE`、`TOO_LARGE`。`sha256` 不是 64 位小写十六进制的引用会在构造任何路径前被 `refSha256()` 拒绝。

## 理解实现

`AttachmentService` 拥有校验、摘要与引用形状；provider 只负责持久化与读回字节。接受的媒体类型是 `image/png`、`image/jpeg`、`image/webp`、`image/gif`；默认上限 10 MiB，provider 可以通过构造函数给更小的 `maxBytes`。`put()` 解码标准 base64（长度是 4 的倍数、填充只在末尾），拒绝空输入，对解码后的字节算 sha256，并让 `id` 等于该摘要。校验发生在写入之前，被拒绝的图片不会落任何东西。

引用刻意既不含路径也不含 URL：`id` 是不透明内容地址，所有读取方都必须走 `read()`（或未来 provider 的路径解析）。`imageExtension()` 把媒体类型映射到 `.png` / `.jpg` / `.webp` / `.gif`，provider 用它挑文件名。

## 进一步探索

- [`@new-harness/attachment-local`](../attachment-local/README.zh.md)——本地 provider：`<home>/attachments/<sha256>.<ext>`、原子写、读时核对摘要。
- [`@new-harness/llm`](../../core/llm/README.zh.md)——`ImageBlock` 携带附件引用或内联字节。
- [`@new-harness/record`](../../core/record/README.zh.md)——`appendUserMessage()` 把内联图片归一成引用。
- [`@new-harness/loop`](../../agent/loop/README.zh.md)——`buildRequest()` 把引用解析成内联字节交给 adapter。

## 模型体验

### 模型看到什么

模型看不到引用：loop 在 adapter 映射请求之前，把附件引用解析成内联 base64（超出每请求字节预算时解析成文本占位）。日志里只留引用。

### Token 影响

引用本身不增加 token。图片字节只在请求里到达 provider，视觉 token 的账由 provider 记。

### KV Cache 影响

无。服务不持有提示词状态。

## 已知限制与延期工作

- **只收光栅图。** 没有文件、音频或视频；媒体类型由调用方声明，不从字节嗅探。
- **不解码图片。** `put()` 不解析光栅，所以头部合法但内容坏掉的 PNG 也会被收下；像素与尺寸上限留到后续切片。
- **seam 本身没有 offload 预算。** 按请求的图片字节预算与 `[image omitted: <name 或 id>, <size> bytes, budget <budget>]` 占位由 `@new-harness/loop` 施加；本包只存取字节，既不统计也不丢弃图片。
- **没有保留策略。** 内容寻址的字节会一直在，直到本包之外的某个东西删掉它们；seam 没有列表、GC 或引用计数。
- **整段解码。** `put()` 把完整 base64 字符串与解码缓冲读进内存，不流式处理。
- **没有 UI 上传。** 本切片不接受浏览器上传；`POST /api/attach` 仍是宿主另一条旧的文件上传路径。

## 开发备注

这个 seam 让 `llm`、`record`、`loop` 在没有存储后端依赖的情况下对同一个可序列化图片形状达成一致。`id = sha256` 是有意的简化：去重与损坏校验因此免费；以后的 provider 可以加一个独立的不透明 id，而不改变日志形状。
