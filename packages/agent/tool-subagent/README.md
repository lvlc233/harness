---
description: "The model-facing `delegate, subagent_start, subagent_send, and subagent_stop` tool behind `ctx.subagentDelegate`: resolves the calling agent from tool execution context, starts one subagent activation, and returns the child's final answer."
kind: "package-reference"
---

# @new-harness/tool-subagent

English | [中文](README.zh.md)

## Summary

`@new-harness/tool-subagent` registers the model-facing `delegate` tool. A tool call carries `{ prompt, label?, provider? }`; the tool resolves the calling agent from `ToolExecutionContext.caller`, starts one subagent activation, waits for its result, and disposes the activation before returning the child's final text. It is one-shot by design: the model gets an answer, not a live handle.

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

A `delegate` tool with `prompt` and optional `label` / `provider`. The result is the child's final text. The model does not see the child's record, tools, or intermediate steps.

### Token effect

One tool call plus the child's final answer; the child's internal turns do not enter the parent context.

### KV Cache effect

None; the parent's cached prefix is unchanged until the tool result is appended.

## Known Limitations and Deferred Work

- **One-shot only.** The activation is disposed before returning, so the model cannot send follow-ups to the same child.
- **Blocks until done.** A long child turn holds the tool call open; there is no background activation mode.
- **Text result only.** `outputSchema` and structured results are not exposed.
- **Provider defaults to the first registered.** There is no per-agent provider preference.
- **No cancellation tool.** The model can stop its own tool call, but cannot interrupt another activation.

## Dev Note

This package exists to keep the model-facing adapter separate from the subagent runtime. The runtime owns the tree and disposal; the tool owns schema, caller resolution, and one-shot semantics. If continuation becomes a product requirement, it should be added as control tools (send/wait/interrupt) rather than by making this tool return a handle.
