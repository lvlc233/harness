---
description: "文件系统 service definition（ctx.fs）：read、write、list、stat，底层 provider 可替换。"
kind: "package-reference"
---

# @new-harness/fs

[English](README.md) | 中文

## Summary

`@new-harness/fs` 声明 `ctx.fs` service：对绝对路径做 `read`、`write`、`list`、`stat`。它自己不做 I/O。Provider 决定根目录、路径限制、只读、远程或内存存储；工具只依赖这个接口。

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
import { FsService } from '@new-harness/fs'

class MemoryFs extends FsService {
  async read(path, maxBytes) { /* ... */ }
  async write(path, data) { /* ... */ }
  async list(path) { /* ... */ }
  async stat(path) { /* ... */ }
}
```

宿主通常先挂 provider（`@new-harness/fs-local`），再挂工具。

## Understand the implementation

`FsService` 是注册为 `fs` 的抽象 Cordis `Service`。`read` 带字节上限，provider 可以在分配前拒绝大文件；`write` 收字节并负责创建父目录；`list` 返回排序后的 `{ name, directory }`；`stat` 返回文件/目录/大小。路径限制是 provider 的职责，不在这个包里。

## Further Exploration

- [`@new-harness/fs-local`](../fs-local/README.md)——本地磁盘 provider。
- [`@new-harness/tool-fs`](../tool-fs/README.md)——consumer（read_file/write_file/list_dir）。
- [`@new-harness/base`](../../bundle/base/README.md)——挂载本地 provider。

## Model Experience

### What the model sees

不直接看到；它看到工具。换 provider 改变工具读写的位置，不改变 schema。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只有四个方法。** 没有复制、移动、删除、watch 或 glob。
- **绝对路径。** consumer 先解析；没有根相对 API。
- **不协商能力。** provider 不能声明支持哪些方法。
- **没有事件流。** 没有变更通知。
- **搜索还没迁移。** `tool-search` 仍直接使用 `node:fs`。

## Dev Note

这个包存在，是为了让 `tool-fs` 能用内存 provider 测试，以后也能接远程 provider。接口刻意很小：只覆盖当前工具需要的东西。
