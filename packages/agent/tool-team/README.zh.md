---
description: "team 与 workflow 工具：并行启动兄弟子 agent，或串行执行委派步骤。"
kind: "package-reference"
---

# @new-harness/tool-team

[English](README.md) | 中文

## Summary

`@new-harness/tool-team` 在 `ctx.tools` 上声明两个工具：`team` 并行启动多个子 agent 并返回结果，`workflow` 依次启动。两者都用调用方 agent 作为 parent 调 `ctx.subagents.startActivation`，并在 `finally` 释放所有 activation。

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
import { TeamTools } from '@new-harness/tool-team'

new TeamTools(ctx) // declares team and workflow
```

`base` 在启用 subagents 且 `team` 不为 `false` 时挂载。

## Understand the implementation

`team` 解析 `{ tasks: [{ prompt, label?, model? }] }`，启动全部 activation，`Promise.all` 等待，再格式化为 `[n] result`。`workflow` 解析 `{ steps: string[] }`，逐个启动，并在下一个前释放当前。两者都要求 `context.agent`；缺调用方是工具错误。

## Further Exploration

- [`@new-harness/subagent`](../subagent/README.md)——activation 树与释放。
- [`@new-harness/subagent-local`](../subagent-local/README.md)——本地子 agent provider。
- [`@new-harness/tools`](../../core/tools/README.md)——工具执行上下文。

## Model Experience

### What the model sees

`team` 的并发结果或 `workflow` 的步骤结果，按编号一行行返回。子 agent 看到与父相同的全局/scoped 工具。

### Token effect

每个子 agent 轮次都会计费；父只收到格式化文本。

### KV Cache effect

无；每个子 agent 有独立 record 与请求。

## Known Limitations and Deferred Work

- **carry 是 opt-in。** workflow.carry: true 会附加上一步结果；没有通用依赖图。
- **没有 team 级深度上限。** 这两个工具不传 `maxDepth`。
- **不流式。** 工具等全部结果。
- **一个失败不会取消兄弟。** `finally` 在批次 settle 后释放已启动的 activation。
- **没有 per-task 工具/skill。** 只暴露模型覆盖。
- **没有 UI。** 结果作为工具内容。

## Dev Note

这些工具只做编排：子 agent 由 subagent 运行时拥有，这个包只负责并行/串行形状。
