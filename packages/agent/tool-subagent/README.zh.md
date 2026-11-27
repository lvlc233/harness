---
description: "`ctx.subagentDelegate` 背后的 `delegate, subagent_start, subagent_send, and subagent_stop` 工具：从工具执行上下文解析调用方 agent，启动一次 subagent activation，返回子 agent 的最终回答。"
kind: "package-reference"
---

# @new-harness/tool-subagent

[English](README.md) | 中文

## Summary

`@new-harness/tool-subagent` 注册面向模型的 `delegate` 工具。一次调用带 `{ prompt, label?, provider? }`；工具从 `ToolExecutionContext.caller` 解析调用方 agent，启动一次 subagent activation，等结果并在返回前释放 activation，把子 agent 的最终文本交给模型。它是一次性的：模型拿到回答，不拿到活动句柄。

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

一个 `delegate` 工具，参数是 `prompt` 与可选的 `label` / `provider`；结果是子 agent 的最终文本。模型看不到子 agent 的 record、工具或中间步骤。

### Token effect

一次工具调用加子 agent 的最终回答；子 agent 的内部轮次不进入父上下文。

### KV Cache effect

无；工具结果写回前，父的缓存前缀不变。

## Known Limitations and Deferred Work

- **只有一次性。** 返回前 activation 已释放，模型不能对同一个子 agent 追加输入。
- **阻塞到结束。** 子 agent 轮次长，工具调用就一直挂着；没有后台 activation 模式。
- **只有文本结果。** `outputSchema` 与结构化结果没有暴露。
- **provider 默认取第一个注册的。** 没有 per-agent 的 provider 偏好。
- **没有取消工具。** 模型能停自己的工具调用，但不能中断别的 activation。

## Dev Note

这个包把面向模型的适配面与 subagent 运行时分开：运行时拥有树与释放，工具只拥有 schema、调用方解析和一次性语义。将来需要 continuation，应该加控制工具（send/wait/interrupt），而不是让这个工具返回 handle。
