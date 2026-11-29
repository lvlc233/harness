---
description: "本地附件 provider：`<home>/attachments/<sha256>.<ext>` 内容寻址的图片与文件、临时文件 + rename 原子写、读时核对摘要、同字节去重、总量配额与显式 GC。"
kind: "package-reference"
---

# @new-harness/attachment-local

[English](README.md) | 中文

## 概述

`@new-harness/attachment-local` 用本地磁盘实现 `ctx.attachments`。每张图片或每份文件落成一个文件，名为 `<home>/attachments/` 下的 `<sha256>.<ext>`；相同字节指向同一个文件；写入走临时文件 + `rename`；`read()` 在返回前重新计算摘要。provider 按 harness home 隔离，不同 home 的两个 profile 不会共享附件。进程重启不改变任何事：`has()` 与 `read()` 只凭路径工作。总量配额（`maxTotalBytes`，缺省 1 GiB）在写入将超限时先跑受控 GC——只删没有被任何会话日志引用的附件——仍然放不下才以 `QUOTA_EXCEEDED` 失败。`gc()` 也可以显式调用。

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

```text
import { LocalAttachmentService } from '@new-harness/attachment-local'

new LocalAttachmentService(ctx, { home })          // <home>/attachments/
new LocalAttachmentService(ctx, { home, maxBytes: 2 * 1024 * 1024 })
new LocalAttachmentService(ctx, { home, maxFileBytes: 5 * 1024 * 1024, maxTotalBytes: 200 * 1024 * 1024 })

const ref = await ctx.attachments.put({ mediaType: 'image/png', data })
const stored = await ctx.attachments.read(ref)

const file = await ctx.attachments.putFile({ mediaType: 'text/plain', data, name: 'notes.txt' })
const fileBytes = await ctx.attachments.readFile(file)

const result = await service.gc() // { removed, bytes }
```

`@new-harness/bundle-core` 在 `attachments` 行上带着 harness home 挂载它，所以默认 harness 已经有 `ctx.attachments`。目录在第一次写入时才创建；挂载 provider 不写任何东西。

provider 默认在启动时先做一次受控 GC（`gcOnStart: false` 可关）；首次写入会等这一轮结束，避免把刚写入的附件误判成孤儿。同一套 GC 也会在配额压力时触发。CLI 另外提供显式入口：

```text
new-harness attachments gc [--profile <name>] [--home <dir>]
removed 2 attachment(s), 8192 bytes
```

## 理解实现

`AttachmentService.put()` / `putFile()` 负责媒体类型、base64、空输入、大小与 sha256 校验；本包只实现存储的一半：

- `store(ref, bytes)` / `storeFile(ref, bytes)`：`<sha256>.<ext>` 已存在就跳过写入；否则先按总量配额预占，再创建 `attachments/`，在同一目录写一个 `.tmp` 文件（`flag: 'wx'`），最后 rename 到最终名字。Windows 的 rename 不能覆盖已存在的目标，并发写同一内容时落后的一方按成功处理并删掉临时文件。
- 配额预占先看缓存总量。写入将超过 `maxTotalBytes` 时，先跑与 `gc()` 相同的受控回收（只删未被引用的附件，临时文件不动），重新扫描后再判定。仍然放不下——通常是所有附件都被会话日志引用——才抛 `QUOTA_EXCEEDED`；绝不会为了腾地方删除被引用的字节。
- `read(ref)` / `readFile(ref)`：读文件、重算 sha256，与引用不一致时以 `CORRUPT` 拒绝；文件不存在是 `MISSING`，不是静默返回空内容。
- `has(ref)`：把图片引用映射成路径后 stat；非法引用（sha256 不是 64 位十六进制或媒体类型不支持）返回 `false`，不抛错。
- `totalBytes()`：返回配额判定用的总量缓存；首次使用时扫描目录填充，每次成功写入后累加，`gc()` 后失效。
- `gc()`：扫描 `<home>/attachments/*` 与 `<home>/sessions/*.jsonl`；某个 64 位十六进制 id（sha256，也就是引用 id）出现在任一会话日志里就保留，否则删除。只处理文件名以 64 位摘要开头的普通文件，临时文件不动。返回 `{ removed, bytes }`。

文件名只由 `ref.sha256` 与 `ref.mediaType` 推出：图片走固定的 `.png` / `.jpg` / `.webp` / `.gif` 映射，文件走 `fileExtension()`（例如 `text/plain` → `.txt`）。展示名不影响路径，所以读取方只凭 `mediaType` 就能重建路径。这让存储成为内容寻址、可幂等重放，也意味着手改日志里一个看起来合法的摘要逃不出 `attachments/` 目录。

并发下配额只是近似（两个同时开始的写入可能在任一方落盘前都通过检查），对单进程本地存储可以接受。自动回收刻意保守：只删会话日志没提到的字节，绝不删被引用的附件，也绝不动临时文件；当被引用的附件本身就超过配额时，新写入会持续失败，而不是丢掉历史。

## 进一步探索

- [`@new-harness/attachment`](../attachment/README.zh.md)——seam、引用形状、校验规则与文件扩展名。
- [`@new-harness/bundle-core`](../../bundle/core/README.zh.md)——挂载本 provider 的 `attachments` 行。
- [`@new-harness/loop`](../../agent/loop/README.zh.md)——把图片引用解析成内联字节，把文件块映射成 `[file <name>]` 文本。
- [`@new-harness/cli`](../../../apps/cli)——`attachments gc` 子命令。

## 模型体验

### 模型看到什么

只有内联图片字节（在 `buildRequest()` 解析引用之后），以及文件的 `[file <name>]` 文本。本地路径从不进入提示词。

### Token 影响

存储不增加 token。字节的视觉 token 成本是 provider 的账；文件不参与图片预算。

### KV Cache 影响

无。文件不可变且内容寻址，但缓存路径不观察它们。

## 已知限制与延期工作

- **只在本地磁盘。** 没有对象存储、签名 URL，也没有跨机器的共享存储。
- **回收粗粒度且只看日志。** `gc()` 与配额路径都保留任何在会话日志里出现过 64 位摘要的附件，包括已被替换/隐藏的事件与无关的 64 位十六进制串；都不检查某条活 record 是否真的还能解析该引用，也都没有自动调度。因此配额写入可能回收一条刚写入、消息尚未进日志的附件——日志是这个 provider 唯一的存活信号。
- **配额按 provider 实例且是近似值。** 它由一次目录扫描算出后缓存；另一个进程写同一个 home 的字节要等重启或 GC 后才反映进来。
- **不解码图片。** 扩展名来自声明的媒体类型，内容原样存储；标错类型的图片会一直标错。
- **没有 per-home 沙箱。** provider 信任组装层给的 `home`，不再收窄它。
- **整文件 I/O。** `read()` 每次读完整文件并重算摘要；没有流式或缓存。
- **并发写依赖 rename。** 两个进程写相同字节都会成功，但落后一方要等自己的 rename 失败后才删临时文件；写与 rename 之间崩溃会留下 `.tmp` 文件。

## 开发备注

provider 不维护索引也不建锁文件：文件名就是索引。这让重启语义变得平凡，也让删除只是一个普通文件操作。GC 从会话日志重新推导存活，而不是维护索引——所以它显式且保守：多留一段字节可以挽回，删掉被引用的字节不行。
