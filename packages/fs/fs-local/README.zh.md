---
description: "本地文件系统 provider：把 ctx.fs 实现为真实磁盘，根目录固定，可只读。"
kind: "package-reference">
---

# @new-harness/fs-local

[English](README.md) | 中文

## Summary

`@new-harness/fs-local` 实现 `ctx.fs`：`LocalFsProvider` 把根目录固定，所有路径先解析到根目录内再操作；`readOnly: true` 时拒绝写入。它是 `@new-harness/fs` 的本地 provider。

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
import { LocalFsProvider } from '@new-harness/fs-local'

new LocalFsProvider(ctx, { root: process.cwd() })
// or new LocalFsProvider(ctx, { root: cwd, readOnly: true })
```

## Understand the implementation

构造时 `resolve` 根目录。`read` 先 `stat`，要求是普通文件并在字节上限内；`write` 在只读时直接抛错，否则创建父目录并写字节；`list` 用 `readdir` 并排序；`stat` 返回文件/目录/大小。路径逃出根目录抛 `escapes the filesystem root`。

## Further Exploration

- [`@new-harness/fs`](../fs/README.md) — service definition。
- [`@new-harness/tool-fs`](../tool-fs/README.md) — consumer。
- [`@new-harness/base`](../../bundle/base/README.md) — 默认 provider。

## Model Experience

### What the model sees

不直接看到；工具行为随 provider 变。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **符号链接可能逃出根目录。** 只做 `resolve` 前缀检查，没有 `realpath`。
- **没有删除/移动/复制。**
- **没有磁盘配额或沙箱。** `readOnly` 只挡写入。
- **同步语义有限。** 没有 watcher。
- **仅本地磁盘。** 远程需要另一个 provider。

## Dev Note

本地 provider 是默认实现，也是 seam 的对照物：把它换成内存或受限实现，工具代码不需要改。
