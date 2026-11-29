---
description: "本地图片附件 provider：`<home>/attachments/<sha256>.<ext>` 内容寻址、临时文件 + rename 原子写、读时核对摘要、同字节去重。"
kind: "package-reference"
---

# @new-harness/attachment-local

[English](README.md) | 中文

## 概述

`@new-harness/attachment-local` 用本地磁盘实现 `ctx.attachments`。每张图片落成一个文件，名为 `<home>/attachments/` 下的 `<sha256>.<ext>`；相同字节指向同一个文件；写入走临时文件 + `rename`；`read()` 在返回前重新计算摘要。provider 按 harness home 隔离，不同 home 的两个 profile 不会共享附件。进程重启不改变任何事：`has()` 与 `read()` 只凭路径工作。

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

const ref = await ctx.attachments.put({ mediaType: 'image/png', data })
const stored = await ctx.attachments.read(ref)
```

`@new-harness/bundle-core` 在 `attachments` 行上带着 harness home 挂载它，所以默认 harness 已经有 `ctx.attachments`。目录在第一次写入时才创建；挂载 provider 不写任何东西。

## 理解实现

`AttachmentService.put()` 负责媒体类型、base64、空输入、大小与 sha256 校验；本包只实现存储的一半：

- `store(ref, bytes)`：`<sha256>.<ext>` 已存在就跳过写入；否则创建 `attachments/`，在同一目录写一个 `.tmp` 文件（`flag: 'wx'`），再 rename 到最终名字。Windows 的 rename 不能覆盖已存在的目标，并发写同一内容时落后的一方按成功处理并删掉临时文件。
- `read(ref)`：读文件、重算 sha256，与引用不一致时以 `CORRUPT` 拒绝；文件不存在是 `MISSING`，不是静默返回空内容。
- `has(ref)`：把引用映射成路径后 stat；非法引用（sha256 不是 64 位十六进制或媒体类型不支持）返回 `false`，不抛错。

文件名只由 `ref.sha256` 与 `ref.mediaType` 推出。这让存储成为内容寻址、可幂等重放，也意味着手改日志里一个看起来合法的摘要逃不出 `attachments/` 目录。

## 进一步探索

- [`@new-harness/attachment`](../attachment/README.zh.md)——seam、引用形状与校验规则。
- [`@new-harness/bundle-core`](../../bundle/core/README.zh.md)——挂载本 provider 的 `attachments` 行。
- [`@new-harness/loop`](../../agent/loop/README.zh.md)——把引用解析成内联字节交给 adapter。

## 模型体验

### 模型看到什么

只有内联字节，在 `buildRequest()` 解析引用之后。本地路径从不进入提示词。

### Token 影响

存储不增加 token。字节的视觉 token 成本是 provider 的账。

### KV Cache 影响

无。文件不可变且内容寻址，但缓存路径不观察它们。

## 已知限制与延期工作

- **只在本地磁盘。** 没有对象存储、签名 URL，也没有跨机器的共享存储。
- **不清理、不回收。** 文件随 home 一直累积；没有引用计数或配额。
- **不解码图片。** 扩展名来自声明的媒体类型，内容原样存储；标错类型的图片会一直标错。
- **没有 per-home 沙箱。** provider 信任组装层给的 `home`，不再收窄它。
- **整文件 I/O。** `read()` 每次读完整图片并重算摘要；没有流式或缓存。
- **并发写依赖 rename。** 两个进程写相同字节都会成功，但落后一方要等自己的 rename 失败后才删临时文件；写与 rename 之间崩溃会留下 `.tmp` 文件。

## 开发备注

provider 不维护索引也不建锁文件：文件名就是索引。这让重启语义变得平凡，也让删除只是一个普通文件操作；代价是保留策略留给后续切片。
