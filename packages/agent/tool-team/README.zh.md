---
description: "team 与 workflow 工具：并行启动兄弟子 agent，或串行执行委派步骤。"
kind: "package-reference"
---

# @new-harness/tool-team

[English](README.md) | 中文

## Summary

`@new-harness/tool-team` 在 `ctx.tools` 上声明两个工具：`team` 并行启动多个子 agent 并返回结果，`workflow_steps` 依次启动。步骤式工具从 `workflow` 改名为 `workflow_steps`，把名字让给 `@new-harness/workflow` 的 DSH 风格脚本编排；步骤语义不变。两者都用调用方 agent 作为 parent 调 `ctx.subagents.startActivation`，并在 `finally` 释放所有 activation。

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

new TeamTools(ctx) // declares team and workflow_steps
```

`base` 在启用 subagents 且 `team` 不为 `false` 时挂载。

## Understand the implementation

`team` 解析 `{ tasks: [{ id?, prompt, label?, model?, dependsOn? }] }`，按就绪波次执行：依赖已落定的任务同波一起启动，用 `Promise.all` 等这一波，依赖方拿到 `Dependency results:` 与 `[id] content`。结果按输入顺序格式化为 `[n] result`。`workflow_steps`（改名后的旧步骤式 workflow；新的脚本编排工具是 `workflow`）接受 `{ steps: (string | { id?, prompt, dependsOn? })[], carry?, maxDepth? }`，按依赖顺序一次执行一步，下一步前释放当前；`carry` 为 true 时把上一步结果拼进下一步。两者都接受 `maxDepth` 并传给每次 activation，且都要求 `context.agent`；缺调用方是工具错误。

## Further Exploration

- [`@new-harness/subagent`](../subagent/README.md)——activation 树与释放。
- [`@new-harness/subagent-local`](../subagent-local/README.md)——本地子 agent provider。
- [`@new-harness/tools`](../../core/tools/README.md)——工具执行上下文。

## Model Experience

### What the model sees

`team` 的并发结果或 `workflow_steps` 的步骤结果，按编号一行行返回。子 agent 看到与父相同的全局/scoped 工具。

### Token effect

每个子 agent 轮次都会计费；父只收到格式化文本。

### KV Cache effect

无；每个子 agent 有独立 record 与请求。

## Known Limitations and Deferred Work

- **按波次，而不是全图并行。** `team` 让同一波内所有就绪任务并发，但任务仍要等整波结束；`workflow` 仍是一步接一步。
- **深度上限由调用方控制。** 两个工具都接受 `maxDepth` 并传给每次 activation；工具内部没有额外上限。
- **不流式。** 工具等全部结果。
- **一个失败不会取消兄弟。** `finally` 在批次 settle 后释放已启动的 activation。
- **没有 per-task 工具/skill。** 只暴露模型覆盖。
- **没有 UI。** 结果作为工具内容。

## Dev Note

这些工具只做编排：子 agent 由 subagent 运行时拥有，这个包只负责并行/串行形状。
