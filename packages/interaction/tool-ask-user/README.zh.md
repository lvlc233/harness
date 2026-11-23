---
description: "`ask_user` 工具：agent 通过宿主提供的 ask 函数向人提问；工具自己不读终端。"
kind: "package-reference"
---

# @new-harness/tool-ask-user

[English](README.md) | 中文

## Summary

`@new-harness/tool-ask-user` 通过 `mountAskUserTool(ctx, { ask })` 注册 `ask_user`。模型给出 `{ question, options? }`；工具把它们交给宿主的 `ask` 函数，并把回答作为文本返回。工具不拥有终端、超时或 UI；CLI、Web 与测试各自实现 `ask`。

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
import { mountAskUserTool } from '@new-harness/tool-ask-user'

const ctx = new Context()
await ctx.use(ToolRegistry)
mountAskUserTool(ctx, {
  ask: async ({ question, options }) => promptUser(question, options),
})
```

模型调用 `ask_user { question, options? }`。

## Understand the implementation

`question` 必须是非空字符串；`options` 必须是字符串数组。请求原样交给 `ask`。空白回答变成 `(empty answer)`，避免模型收到空的工具消息。输入非法时由 tools 注册表转成 `isError` 结果。

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md)——声明与执行。
- [`@new-harness/base`](../../bundle/base/README.md)——提供 `ask` 时挂载本工具。
- [`@new-harness/cli`](../../../apps/cli/README.md)——用终端提示实现 `ask`。

## Model Experience

### What the model sees

一个带问题与可选候选项的工具。结果是用户的回答文本，或 `(empty answer)`。

### Token effect

一问一答；不注入历史。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **没有超时或取消。** 宿主一直等待会卡住该轮；loop 的 cancel 不会中断 `ask`，除非宿主自己实现。
- **回答是自由文本。** `options` 只是展示，不做强制。
- **只面向一个用户。** 没有多用户路由或权限。
- **没有富 UI。** 宿主决定怎么展示；工具只传文本。
- **回答不单独持久化。** 它只作为普通 tool 结果进入 record。

## Dev Note

工具刻意只是对 `ask` 的一次薄调用。把交互 seam 留在宿主，意味着 CLI 提示、Web 对话框与测试桩可以共用同一个工具，而工具不需要知道当前是哪一个。
