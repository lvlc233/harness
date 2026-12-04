---
description: "给 agent 的文件工具：read_file、write_file、list_dir，全部限制在一个工作目录内，并带大小上限。"
kind: "package-reference"
---

# @new-harness/tool-fs

[English](README.md) | 中文

## Summary

`@new-harness/tool-fs` 通过 `mountFsTools(ctx, { cwd })` 注册三个工具：`read_file`、`write_file`、`list_dir`。所有相对路径都相对给定工作目录解析；绝对路径与逃出目录的 `..` 会被拒绝。读取默认上限 1 MiB，写入会创建父目录，工具失败由 tools 注册表转成 `isError` 结果。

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
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { mountFsTools } from '@new-harness/tool-fs'

const ctx = new Context()
await ctx.use(ToolRegistry)
const dispose = mountFsTools(ctx, { cwd: process.cwd(), maxFileBytes: 1024 * 1024 })
```

模型看到的工具：

- `read_file { path }`——工作目录下的 UTF-8 文本；
- `write_file { path, content }`——写完整内容，自动创建父目录；
- `list_dir { path? }`——名字列表，目录带 `/`，默认 `.`。

## Understand the implementation

`inside()` 把输入相对 `cwd` 解析，并拒绝根目录之外的任何路径，所以 `../x` 与绝对路径都会失败。`read_file` 先用 `stat()` 确认是普通文件并检查大小上限。`write_file` 写整个文件，不是追加或补丁。`list_dir` 按名字排序并标记目录。

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md)——声明、schema、执行与错误结果。

## Model Experience

### What the model sees

三个带简单 JSON Schema 的工具。结果是纯文本：文件内容、写入确认或名字列表。

### Token effect

读取返回整个文件；没有分页。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只处理文本。** 二进制文件与非 UTF-8 编码不支持。
- **没有编辑/补丁工具。** 写入会替换整个文件。
- **没有审批与沙箱。** 边界是 fs provider 的根、工作目录检查与 `fs/observation`（先读后写）；它们都不是安全沙箱。
- **没有忽略规则。** `list_dir` 会列出 `.git`、`node_modules` 等全部内容。
- **一次挂载一个工作目录。** 换目录需要重新挂载。

## Dev Note

工具是普通函数，不是 service：由 bundle 决定工作目录与何时卸载。把它们挡在 `agent`/`loop` 之外，意味着同一个注册表以后还能挂别的工具集。
