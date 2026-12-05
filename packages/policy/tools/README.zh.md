---
description: "按名字的工具守卫与只读预设：allow、deny，以及未列出工具的默认拒绝。"
kind: "package-reference"
---

# @new-harness/tool-policy

[English](README.md) | 中文

## Summary

`@new-harness/tool-policy` 为 `ctx.tools.use()` 构建 `ToolGuard`。`createToolPolicy({ allow, deny, fallback })` 先查 deny，再查 allow，最后用 fallback（默认 `deny`）。`readOnlyToolsPolicy()` 允许只读工具集，拒绝其它所有工具，包括 MCP 这类未知工具。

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
import { readOnlyToolsPolicy } from '@new-harness/tool-policy'
import { createHarness } from '@new-harness/base'

const harness = await createHarness({ guard: readOnlyToolsPolicy() })
```

CLI：

```sh
npm run chat -- --read-only-tools
```

## Understand the implementation

守卫收到原始 `ToolCall` 与执行上下文。返回 `undefined` 放行；返回 `{ content, isError }` 拦截，结果直接交给模型。deny 优先于 allow；fallback 决定未列出的名字。`READ_ONLY_TOOLS` 是固定白名单：读文件、列目录、检索、fetch、技能列表/加载、ask_user、todo 读写；`write_file`、`run_command` 与未知工具都拒绝。

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md)——`use(guard)` 与执行。
- [`@new-harness/base`](../../bundle/base/README.md)——`guard` 选项。

## Model Experience

### What the model sees

一条普通的 `isError: true` 工具结果，内容含 `blocked by policy`。模型可以改用只读策略，而不是盲目重试。

### Token effect

无。

### KV Cache effect

工具 schema 列表不变；只有结果不同。

## Known Limitations and Deferred Work

- **只看名字。** 不检查路径、参数或命令。
- **只读列表固定。** 新增只读工具需要手动加入 `READ_ONLY_TOOLS`。
- **只读工具策略下 MCP 工具被拒绝。** 预设不认识它们。
- **没有按轮策略。** 除非宿主替换，守卫在 harness 生命周期内固定。
- **不是沙箱。** 被允许的工具仍然可以做它实现里的任何事。

## Dev Note

策略是守卫，不是工具包装：它在执行前运行，被拒绝的工具拿不到参数。这样决定是同步且可审计的。
