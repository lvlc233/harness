---
description: "The `SubagentRuntime` service behind `ctx.subagents`: each activation is one child-agent execution with a provider seam, activation nodes, depth limits, and child-first disposal; the parent-child tree itself lives in `@new-harness/agent-relation`."
kind: "package-reference"
---

# @new-harness/subagent

English | [中文](README.zh.md)

## Summary

`@new-harness/subagent` provides `ctx.subagents`. An **activation** is one child-agent execution: a provider creates the child agent, and the runtime owns the activation nodes, delivery, cancellation, and child-first disposal. `startActivation()` returns a `SubagentActivation` handle — `childId`, `name`, `depth`, `result`, `send()`, `interrupt()`, `dispose()` — not a relation record. The request carries an optional `mode` (an Agent mode id) next to `route`; the runtime forwards it to the provider without interpreting it, because resolving and enforcing a mode belongs to the provider and the loop. The parent-child tree, the depth of any agent, and ancestor/descendant queries are held by `@new-harness/agent-relation` (`ctx.agentRelations`): this package links an edge on start and releases it on disposal, but it does not own the tree.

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

### Mount the registries and register a provider

`SubagentRuntime` injects `agents` and `agentRelations`, so both registries must be mounted first. A provider decides how a child is created and how its result is captured.

```text
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import AgentRelationRegistry from '@new-harness/agent-relation'
import SubagentRuntime from '@new-harness/subagent'

const ctx = new Context()
await ctx.use(AgentRegistry)
await ctx.use(AgentRelationRegistry)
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
  mode: 'chat', // agent mode id; the provider resolves it, or applies its defaultMode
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

These are views onto this runtime's activations. For the bare graph — parent of an arbitrary agent, ancestors, descendants — use `ctx.agentRelations` directly.

## Understand the implementation

### What an activation owns

Each activation records its parent, child, depth, and a disposable node in two maps: by activation id and by child id. A child may have only one live activation; starting a second one for the same child is rejected with `SUBAGENT_DUPLICATE_CHILD`. The parent-child edge lives in `ctx.agentRelations` with `{ activation, provider }` as metadata, and the node keeps the disposer that removes it. Depth is derived: `ctx.agentRelations.depthOf(parent) + 1`, compared against `maxDepth` before the provider starts.

### Disposal order

`dispose()` releases exactly one activation and is idempotent: it releases the edge, deletes the two map entries, then disposes the child and emits `subagent/stopped`. Disposing a parent agent triggers `disposeDescendants`, which asks `ctx.agentRelations` for the whole descendant list, maps the ids back to this runtime's nodes, and disposes deepest-first. A child disposed externally has its edge released and its entries removed without being disposed twice.

### Events

`subagent/started` and `subagent/stopped` carry the activation. Edge changes are broadcast separately by `@new-harness/agent-relation` as `agent-relation/linked` and `agent-relation/unlinked`. There is no message event: follow-ups go through the child's own agent inbox.

## Further Exploration

- [`@new-harness/agent-relation`](../relation/README.md) — the ownership graph this package links into: single-parent validation, derived depth/ancestors/descendants, link events.
- [`@new-harness/agent`](../../core/agent/README.md) — identity, inbox, phases, and the driver seam.
- [`@new-harness/loop`](../loop/README.md) — one driver that can run a child agent's turns.

## Model Experience

### What the model sees

Nothing yet. This package exposes the runtime API; a model-facing delegation tool is not included, and needs an agent-scoped tool seam to know which agent is calling.

### Token effect

None of its own; tokens belong to the child agent's driver.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **No tool declarations here.** The runtime registers no tools; `delegate` (and the team tools) live in `@new-harness/tool-subagent` and call `ctx.subagents.startActivation()` with the calling agent taken from the tool context. A host that wants a different tool surface must add its own adapter.
- **Provider owns creation.** This package does not create agents, records, or drivers; all of that is the provider's job.
- **The tree is not this package's.** Depth and ancestry are delegated to `ctx.agentRelations`; if the edge is released, this runtime cannot answer for that child any more. `depthOf()` returns `undefined` for anything that is not a live child here.
- **In memory only.** Neither the activation nodes nor the relation graph is persisted; a restart starts with no activations.
- **No continuation protocol.** Follow-ups are plain `send()`; there is no typed conversation or resume-after-completion contract.
- **No result correlation.** The provider defines how `result` settles; the runtime does not verify it matches the child or the prompt.
- **No capacity limit.** `maxDepth` bounds depth, not the number of concurrent activations.

## Dev Note

This package exists because a subagent relation is a runtime, not a record: it has a child process, delivery, cancellation, and disposal order. The handle points at the child execution, while the parent-child tree is now an edge in `@new-harness/agent-relation` — the split keeps the graph reusable and leaves activation-only state here. If a future team implementation needs a long-lived relation handle detached from one child, it should read the graph rather than force that shape into the runtime.
