---
description: "The `SubagentRuntime` service behind `ctx.subagents`: each activation is one child-agent execution, with a provider seam, runtime tree membership, depth limits, and child-first disposal."
kind: "package-reference"
---

# @new-harness/subagent

English | [中文](README.zh.md)

## Summary

`@new-harness/subagent` provides `ctx.subagents`. An **activation** is one child-agent execution: a provider creates the child agent, and the runtime owns the parent-child tree, depth, delivery, cancellation, and child-first disposal. `startActivation()` returns a `SubagentActivation` handle — `childId`, `name`, `depth`, `result`, `send()`, `interrupt()`, `dispose()` — not a relation record. The parent-child relation is the runtime tree itself; there is no global relation store.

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

### Mount and register a provider

`SubagentRuntime` injects `agents`. A provider decides how a child is created and how its result is captured.

```text
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import SubagentRuntime from '@new-harness/subagent'

const ctx = new Context()
await ctx.use(AgentRegistry)
await ctx.use(SubagentRuntime)

ctx.subagents.registerProvider({
  name: 'local',
  async start(request) {
    const child = await ctx.agents.create({ driver: /* ... */ })
    child.send({ content: request.prompt, source: 'parent' })
    const result = child.whenIdle().then(() => ({
      childId: child.agent.id,
      content: 'done',
    }))
    return { child, result }
  },
})
```

### Start an activation

```text
const activation = await ctx.subagents.startActivation({
  parent: parent.agent,
  prompt: 'research this',
  label: 'researcher',
  maxDepth: 2,
})

await activation.result       // { childId, content }
activation.send('follow-up')  // 继续给子 agent 输入
activation.interrupt()        // 取消当前工作
await activation.dispose()    // 只关这一次执行
```

### Inspect the tree

```text
ctx.subagents.childrenOf(parent.agent.id)
ctx.subagents.activationOf(childId)
ctx.subagents.depthOf(childId)
await ctx.subagents.disposeDescendants(parent.agent.id)
```

## Understand the implementation

### What an activation owns

Each activation records its parent, child, depth, and a disposable node in three maps: by activation id, by child id, and by parent. A child may have only one live activation; starting a second one for the same child is rejected with `SUBAGENT_DUPLICATE_CHILD`. Depth is parent depth + 1, checked against `maxDepth` before the provider starts.

### Disposal order

`dispose()` releases exactly one activation and is idempotent. Disposing a parent agent triggers `disposeDescendants`, which collects the whole subtree and disposes deepest-first. A child disposed externally removes its activation record without being disposed twice.

### Events

`subagent/started` and `subagent/stopped` carry the activation. There is no message event: follow-ups go through the child's own agent inbox.

## Further Exploration

- [`@new-harness/agent`](../../core/agent/README.md) — identity, inbox, phases, and the driver seam.
- [`@new-harness/loop`](../../core/loop/README.md) — one driver that can run a child agent's turns.

## Model Experience

### What the model sees

Nothing yet. This package exposes the runtime API; a model-facing delegation tool is not included, and needs an agent-scoped tool seam to know which agent is calling.

### Token effect

None of its own; tokens belong to the child agent's driver.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **No tool adapter.** A `delegate` tool cannot be registered safely yet because tool execution carries only a `signal`, not the calling agent.
- **Provider owns creation.** This package does not create agents, records, or drivers; all of that is the provider's job.
- **In memory only.** The activation tree is not persisted; a restart starts with no activations.
- **No continuation protocol.** Follow-ups are plain `send()`; there is no typed conversation or resume-after-completion contract.
- **No result correlation.** The provider defines how `result` settles; the runtime does not verify it matches the child or the prompt.
- **No capacity limit.** `maxDepth` bounds depth, not the number of concurrent activations.

## Dev Note

This package exists because a subagent relation is a runtime, not a record: it has a child process, a tree, depth, delivery, cancellation, and disposal order. The handle points at the child execution, while the parent-child relation is the runtime tree. If a future team implementation needs a long-lived relation handle detached from one child, that is a different shape and should not be forced into this one.
