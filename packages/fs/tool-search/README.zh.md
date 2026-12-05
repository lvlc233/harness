---
description: "给 agent 的检索工具：find_files 按 glob 找路径，search_text 按正则找内容，都限制在一个工作目录内并跳过 vendor 目录。"
kind: "package-reference"
---

# @new-harness/tool-search

[English](README.md) | 中文

## Summary

`@new-harness/tool-search` 通过 `mountSearchTools(ctx, { cwd })` 在 `ctx.fs` 上注册 `find_files` 与 `search_text`。两者遍历工作目录、不跟随符号链接、跳过 `.git`、`node_modules`、`.harness`，并限制结果数。`find_files` 用 `*`、`**`、`?` 匹配相对路径或文件名；`search_text` 对 UTF-8 文件跑 JavaScript 正则，返回 `path:line: text`。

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
import { mountSearchTools } from '@new-harness/tool-search'

const ctx = new Context()
await ctx.use(ToolRegistry)
mountSearchTools(ctx, { cwd: process.cwd() })
```

模型看到的工具：

- `find_files { pattern, maxResults? }`——相对工作目录的路径；
- `search_text { pattern, include?, maxResults? }`——带文件与行号的正则命中。

## Understand the implementation

遍历用 `readdir` 的 `withFileTypes`，跳过符号链接与 vendor 目录，深度上限 12。`find_files` 把 glob 转成正则；不含 `/` 的 glob 通配匹配文件名。`search_text` 编译正则（非法直接是错误结果），可选 include glob 过滤，跳过超过 512 KiB 或含 NUL 字节的文件，默认最多 100 条命中。

## Further Exploration

- [`@new-harness/tool-fs`](../tool-fs/README.md)——读、写、列目录。
- [`@new-harness/base`](../../bundle/base/README.md)——挂载这些工具。

## Model Experience

### What the model sees

两个小 schema 工具。`find_files` 返回排序后的路径列表；`search_text` 返回 `path:line: text`。

### Token effect

结果按条数封顶；内容不做摘要。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只支持 glob 子集。** 没有大括号、字符类、取反或元字符转义。
- **不读 ignore 文件。** 不解析 `.gitignore`；`node_modules`/`dist` 只是部分硬编码。
- **只处理文本。** 二进制文件静默跳过。
- **每次全量扫描。** 没有增量索引；每次调用都走树。
- **正则风险。** 可能有灾难性回溯；工具没有正则超时。

## Dev Note

检索是确定性、本地的：不用 ripgrep、不建索引、不引入外部依赖。遍历与 glob 代码小到可审计，上限保证失控的仓库不会淹没上下文。
