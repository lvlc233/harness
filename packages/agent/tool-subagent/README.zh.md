---
description: "`ctx.subagentDelegate` 背后的 `delegate, subagent_start, subagent_send, and subagent_stop` 工具：从工具执行上下文解析调用方 agent，启动一次 subagent activation，返回子 agent 的最终回答。"
kind: "package-reference"
---

# @new-harness/tool-subagent

[English](README.md) | 中文

## Summary

`@new-harness/tool-subagent` 注册面向模型的 subagent 工具：`delegate`（一次性）以及用于多轮子 agent 的 `subagent_start` / `subagent_send` / `subagent_stop`。`delegate` 带 `{ prompt, label?, provider?, model?, mode? }`，其中 `mode` 是子 agent 的 Agent 模式 id（压过 provider 的 `defaultMode`）；它从 `ToolExecutionContext.agent` 解析调用方 agent，启动一次 activation，等结果并在返回前释放 activation，把子 agent 的最终文本交给模型。控制工具保持 activation 存活，交给模型的是 `childId` 而不是句柄。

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

### Mount the tool

`SubagentDelegateTool` 注入 `agents`、`subagents`、`tools`。先挂 subagent 运行时，再挂本包。

```text
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import ToolRegistry from '@new-harness/tools'
import SubagentRuntime from '@new-harness/subagent'
import SubagentDelegateTool from '@new-harness/tool-subagent'

const ctx = new Context()
await ctx.use(AgentRegistry)
await ctx.use(ToolRegistry)
await ctx.use(SubagentRuntime)
await ctx.use(SubagentDelegateTool)
```

### What the model calls

```json
{
  "prompt": "research the topic",
  "label": "researcher",
  "provider": "local"
}
```

loop 执行工具批时会自动传入调用方 agent；直接调 `ctx.tools.execute()` 需要自己传 `{ agent: <Agent> }`。

多轮路径是显式的：`subagent_start { prompt, label?, model? }` 返回 `childId=<id>` 与第一条回答；`subagent_send { childId, content }` 追加一轮并等待；`subagent_stop { childId }` 释放 activation。只有 `delegate` 是一次性的。

## Understand the implementation

### Caller resolution

工具读 `context.agent`，用 `ctx.agents.get()` 确认它仍然存活；caller 缺失或已不存活都返回 `isError`。工具不猜：没有调用方就不委派。

### One-shot execution

`startActivation()` 创建子 agent；工具等 `activation.result`，然后在 `finally` 里 dispose。子 agent 的回答成为工具结果。调用被中止时工具中断 activation；dispose 仍会执行。

### Failure surfaces

输入非法、缺 caller、caller 已死、provider 错误、子执行失败都变成 `isError` 文本，让模型自己恢复，而不是整批抛错。

## Further Exploration

- [`@new-harness/subagent`](../subagent/README.md)——activation、provider seam、树与释放。
- [`@new-harness/tools`](../../core/tools/README.md)——工具声明与执行，包括调用方 agent。
- [`@new-harness/agent`](../../core/agent/README.md)——只读的 agent 身份。

## Model Experience

### What the model sees

一次性的 `delegate` 工具，参数是 `prompt` 与可选的 `label` / `provider`；结果是子 agent 的最终文本。控制工具（`subagent_start` / `subagent_send` / `subagent_stop`）暴露 `childId`，让模型继续或停止子 agent。模型看不到子 agent 的 record、工具或中间步骤。

### Token effect

一次工具调用加子 agent 的最终回答；子 agent 的内部轮次不进入父上下文。

### KV Cache effect

无；工具结果写回前，父的缓存前缀不变。

## Known Limitations and Deferred Work

- **`delegate` 是一次性的，续轮走控制工具。** `delegate` 返回前释放 activation。`subagent_start` 保持 activation 存活并返回 `childId`；`subagent_send` / `subagent_stop` 按这个 id 操作。存活的 child id 只在当前工具实例内有效，重启或卸载后丢失。
- **结果阻塞。** `delegate`、`subagent_start`、`subagent_send` 都会等子 agent 的回答；没有后台激活方式。
- **只有文本结果。** `outputSchema` 与结构化结果没有暴露。
- **provider 默认取第一个注册的。** 没有 per-agent 的 provider 偏好。
- **停止是显式的。** `subagent_stop` 按 id 释放一个 activation；忘了调的父方会一直留着子 agent，直到运行时释放。

## Dev Note

这个包把面向模型的适配面与 subagent 运行时分开：运行时拥有树与释放，工具只拥有 schema、调用方解析和一次性委派语义。多轮由控制工具（start/send/stop）暴露，`delegate` 本身仍不返回句柄。
