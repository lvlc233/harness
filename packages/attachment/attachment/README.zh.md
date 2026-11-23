---
description: "把上传内容保存到 <cwd>/attachments：净化文件名、重名编号、默认 10 MiB 上限。"
kind: "package-reference"
---

# @new-harness/attachment

[English](README.md) | 中文

## Summary

`@new-harness/attachment` 把上传的原始字节保存到 `<cwd>/attachments/`，返回相对 POSIX 路径。文件名只保留安全的 basename，重名加 `-1`、`-2` 后缀，默认上限 10 MiB。不解析 multipart；调用方交字节进来。

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

```text
import { listAttachments, saveAttachment } from '@new-harness/attachment'

const saved = await saveAttachment(cwd, 'note.txt', bytes)
// { path: 'attachments/note.txt', bytes: 5 }
await listAttachments(cwd)
```

Web host 提供 `POST /api/attach?name=<file>` 接收原始 body。

## Understand the implementation

`sanitizeName` 取 basename（兼容两种分隔符），把不安全字符换成 `_`，去掉开头点，拒绝空名或纯点名，长度上限 120。`uniqueName` 探测目录，在扩展名前追加数字后缀。`saveAttachment` 检查大小、创建 `attachments/`、写字节、返回相对路径。`listAttachments` 返回排序后的文件名，目录不存在时返回空数组。

## Further Exploration

- [`@new-harness/cli`](../../../apps/cli/README.md)——暂不支持上传；文件由工具读取。
- [`apps/web`](../../../apps/web/README.md)——上传端点与 Attach 按钮。

## Model Experience

### What the model sees

只看到宿主放进 prompt 的路径（`[attached: attachments/note.txt]`）；字节不进入上下文。

### Token effect

附件增加一行路径，不是文件内容。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只有原始字节。** 不解析 multipart/form-data。
- **不检查内容。** 扩展名与 MIME 都不验证。
- **不清理。** 附件会在工作目录里累积。
- **只在本地磁盘。** 没有对象存储或签名 URL。
- **命名冲突是设计。** `a.txt` 与 `a-1.txt` 可以同时存在，这是有意的。

## Dev Note

这个包是一个小存储策略，与 HTTP 层分开，让 CLI 或 SDK 以后也能用同一套命名规则附加文件。
