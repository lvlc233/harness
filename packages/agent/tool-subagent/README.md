---
description: "The model-facing `delegate, subagent_start, subagent_send, and subagent_stop` tool behind `ctx.subagentDelegate`: resolves the calling agent from tool execution context, starts one subagent activation, and returns the child's final answer."
kind: "package-reference"
---

# @new-harness/tool-subagent

English | [中文](README.zh.md)

## Summary

`@new-harness/tool-subagent` registers the model-facing subagent tools: `delegate` (one-shot) plus `subagent_start` / `subagent_send` / `subagent_stop` for multi-turn children. `delegate` carries `{ prompt, label?, provider?, model?, mode? }` where `mode` is an Agent mode id for the child (it wins over the provider's `defaultMode`); it resolves the calling agent from `ToolExecutionContext.agent`, starts one activation, waits for the result, and disposes the activation before returning the child's final text. The control tools keep the activation alive and hand the model a `childId` instead of a handle.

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

`SubagentDelegateTool` injects `agents`, `subagents`, and `tools`. Mount the subagent runtime first, then this package.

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

The loop passes the calling agent automatically; a direct `ctx.tools.execute()` call must pass `{ agent: <Agent> }`.

The multi-turn path is explicit: `subagent_start { prompt, label?, model?, mode? }` returns `childId=<id>` plus the first reply; `subagent_send { childId, content }` adds a turn and waits; `subagent_stop { childId }` disposes the activation. Only `delegate` is one-shot.

## Understand the implementation

### Caller resolution

The tool reads `context.agent`, verifies it is still live with `ctx.agents.get()`, and fails with `isError` when the caller is missing or no longer live. The tool never guesses; no caller means no delegation.

### One-shot execution

`startActivation()` creates the child; the tool awaits `activation.result`, then disposes the activation in a `finally`. The child's answer becomes the tool result. If the tool call is aborted, the tool interrupts the activation; the dispose still runs.

### Failure surfaces

Invalid input, missing caller, dead caller, provider errors, and child failures all become `isError` results with a short text, so the model can recover instead of the batch throwing.

## Further Exploration

- [`@new-harness/subagent`](../subagent/README.md) — activation, provider seam, tree, and disposal.
- [`@new-harness/tools`](../../core/tools/README.md) — declaration and execution, including the calling agent.
- [`@new-harness/agent`](../../core/agent/README.md) — read-only agent identity.

## Model Experience

### What the model sees

A one-shot `delegate` tool with `prompt` and optional `label` / `provider` / `model` / `mode`; its result is the child's final text. The control tools (`subagent_start` / `subagent_send` / `subagent_stop`) expose a `childId` so the model can continue or stop the child. The model does not see the child's record, tools, or intermediate steps.

### Token effect

One tool call plus the child's final answer; the child's internal turns do not enter the parent context.

### KV Cache effect

None; the parent's cached prefix is unchanged until the tool result is appended.

## Known Limitations and Deferred Work

- **`delegate` is one-shot; continuations use the control tools.** `delegate` disposes its activation before returning. `subagent_start` keeps the activation alive and returns `childId`; `subagent_send` / `subagent_stop` operate on that id. Live child ids are per tool instance, so a restart or unmount forgets them.
- **Blocking results.** `delegate`, `subagent_start`, and `subagent_send` all wait for the child's reply; there is no background activation.
- **Text result only.** `outputSchema` and structured results are not exposed.
- **Provider defaults to the first registered.** There is no per-agent provider preference.
- **Stop is explicit.** `subagent_stop` disposes one activation by id; a parent that forgets it leaves the child until the runtime disposes it.

## Dev Note

This package exists to keep the model-facing adapter separate from the subagent runtime. The runtime owns the tree and disposal; the tools own schema, caller resolution, and the one-shot `delegate` contract. Multi-turn control is exposed through the `subagent_start` / `subagent_send` / `subagent_stop` tools rather than by making `delegate` return a handle.
