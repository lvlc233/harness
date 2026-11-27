---
description: "The `ctx.agentRelations` service: a third-party-held single-parent ownership graph over `AgentId`s, with shape checks for self/duplicate-parent/cycle, derived depth/ancestor/descendant queries, and `agent-relation/*` link events."
kind: "package-reference"
---

# @new-harness/agent-relation

English | [中文](README.zh.md)

## Summary

`@new-harness/agent-relation` provides `ctx.agentRelations`, a runtime ownership graph between agents. It stores edges, validates their shape, answers derived queries, and broadcasts link events. It does not own nodes, never calls `dispose()`, and never listens to the agent lifecycle: the graph holds edges only, and whoever established an edge cleans it up. Depth, ancestors, and descendants are computed on demand from the edges rather than cached as separate state, so there is one source of truth. The graph is a single-parent tree today; each child has at most one incoming `owner` edge.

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

### Mount the registry and link two agents

`AgentRelationRegistry` extends Cordis `Service` and registers itself as `ctx.agentRelations`; it is also the package default export. Both sides are plain `AgentId`s, so linking needs no live agent.

```text
import { Context } from 'cordis'
import AgentRelationRegistry from '@new-harness/agent-relation'

const ctx = new Context()
await ctx.use(AgentRelationRegistry) // provides ctx.agentRelations

const release = ctx.agentRelations.link(parent.id, child.id, { activation: 'activation-1' })
release() // removes the edge; idempotent
```

`link()` returns an idempotent disposer. The first call removes the edge and emits `agent-relation/unlinked`; later calls do nothing. A disposer therefore belongs to the edge it created — it never removes an edge established later by someone else.

### Query the graph

```text
ctx.agentRelations.parentOf(childId)          // AgentId | undefined
ctx.agentRelations.childrenOf(parentId)       // direct children, in link() order
ctx.agentRelations.ancestorsOf(agentId)       // nearest parent first
ctx.agentRelations.descendantsOf(agentId)     // parent first, depth-first
ctx.agentRelations.depthOf(agentId)           // 0 for a root
ctx.agentRelations.relations()                // every edge, in child insertion order
```

`childrenOf()`, `ancestorsOf()`, `descendantsOf()`, and `relations()` return frozen arrays. `descendantsOf()` excludes the starting agent itself, lists a child before its own children, and visits siblings in `link()` order. `depthOf()` walks the parent chain and counts edges, so a root is `0` and the depth of any node changes as soon as an edge changes.

### Read the events

```text
ctx.on('agent-relation/linked', (relation) => { /* relation.parent, relation.child, relation.at, relation.meta */ })
ctx.on('agent-relation/unlinked', (relation) => { /* the same frozen edge object */ })
```

The two events carry the same frozen `AgentRelation`; a listener can compare identity. `meta` is whatever the establishing layer passed and is stored by reference, unopened and unvalidated.

### Rejections

```text
ctx.agentRelations.link(a, a)         // AgentRelationError: RELATION_SELF
ctx.agentRelations.link(a, b)         // ok
ctx.agentRelations.link(a, b)         // AgentRelationError: RELATION_DUPLICATE_PARENT
ctx.agentRelations.link(b, c)         // ok
ctx.agentRelations.link(c, a)         // AgentRelationError: RELATION_CYCLE
```

A rejection never mutates the graph: validation runs before the edge is written and before any event is emitted.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the package realizes the behavior above; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

The package separates "who owns whom" from "what an agent is". The graph is held by a third party, not by the nodes: `AgentRelationRegistry` knows `AgentId` strings and nothing else about agents. It does not create, dispose, or observe them — a relation can outlive its node on paper, and the registry will not notice. That is deliberate: ownership of the node stays with the layer that created it, so this package cannot double-dispose or resurrect anything.

### Single-parent tree validation

An edge is `{ kind: 'owner', parent, child, at, meta? }`. Validation runs in a fixed order before anything is written:

1. `parent === child` → `RELATION_SELF`.
2. The child already has an incoming edge → `RELATION_DUPLICATE_PARENT`, even for the same parent. Re-linking an existing edge therefore requires releasing it first.
3. The child appears in the parent's ancestor chain → `RELATION_CYCLE`; this is the edge that would close the loop.

Because a tree is built only from accepted edges, the parent chain is always finite, and the ancestor walk terminates. The cycle check still scans the chain explicitly so a caller cannot close a loop through a chain that validation would have to traverse.

### Storage

Two maps hold the whole graph:

```text
byChild:  child key  → AgentRelation     // the incoming edge; enforces at most one parent
children: parent key → AgentRelation[]   // outgoing edges, in link() order
```

`parentOf` is one `byChild` lookup. `childrenOf` maps the ordered outgoing array. `relations()` iterates `byChild`, which is insertion-ordered by child, so it is the "edge established order" view. `ancestorsOf` follows `byChild` upward; `descendantsOf` walks `children` downward depth-first; `depthOf` counts `byChild` hops. All three keep a `seen` set so a corrupt graph — or a defensive check — cannot loop forever.

### Cleanup belongs to the establisher

There is no `dispose()` on the registry and no lifecycle hook that removes edges. The only removal path is the disposer `link()` returned. It is idempotent through a local `released` flag, and `unlink()` re-checks that the stored incoming edge is still the same object before deleting it, so an old disposer cannot disturb a newer edge. Removal emits `agent-relation/unlinked` with the same frozen relation object that `linked` carried.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `AgentRelationRegistry`: `link()` and the disposer, the two maps, the derived queries, and the `ctx.agentRelations` / `agent-relation/*` augmentation |
| [`src/types.ts`](src/types.ts) | `AgentRelationKind`, `AgentRelation`, `AgentRelationErrorCode`, `AgentRelationError` |
| [`tests/relation.spec.ts`](tests/relation.spec.ts) | the seven behavior contracts: ordering, derived queries, error codes, idempotent release, meta, empty queries after release |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The package-level contract is enough for most consumers; read these when you need the surrounding mechanics.

- [`src/index.ts`](src/index.ts) — one class, two maps, six queries; the whole mechanism fits in one file.
- [`src/types.ts`](src/types.ts) — the edge shape, the three error codes, and the error class.
- [`@new-harness/subagent`](../subagent/README.md) — the first consumer: activation nodes stay there, the parent-child tree and depth live here.
- [`@new-harness/agent`](../../core/agent/README.md) — identity, inbox, and the disposal event the subagent layer listens to.

-----

<a id="model-experience"></a>
## Model Experience

This package never touches a model request.

### What the model sees

Nothing. The graph produces no messages, prompts, or tool declarations; a delegation tool that reads it is a different package's job.

### Token effect

None. The package holds no prompt text and counts no tokens.

### KV Cache effect

None. Edges do not affect the request prefix or message ordering.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

These are current constraints of the contract, not a task backlog.

- **Single parent only.** The graph is a tree: one incoming `owner` edge per child. Dependency DAGs (multiple parents) are not in this package; add them when a consumer needs them rather than widening this shape now.
- **No persistent lineage.** The graph is in memory and dies with the process. There is no catalog, export, or restore of historical parentage; a persisted lineage format belongs here only once something consumes it.
- **The registry does not own nodes.** It never disposes an agent and never reacts to one dying. If the establisher forgets its disposer, the edge stays — a stale edge is the establisher's leak, not the registry's.
- **`meta` is opaque.** Values are stored by reference with no validation, cloning, or freezing. A caller that mutates a meta object after linking changes what later readers observe.
- **No re-parenting or moving.** Moving a child means releasing the old edge and establishing a new one; there is no atomic "replace parent" operation.
- **One edge kind.** Only `owner` exists. Other kinds (sibling, delegation, supervision) are not modelled.
- **No ordering guarantees for events.** `agent-relation/linked` fires after the edge is readable, so a listener sees a consistent graph, but listener order among listeners is Cordis's concern, not this package's.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- `npm run check` — TypeScript plus the export JSDoc gate.
- `npm test` — contract tests under `packages/**/tests/*.spec.ts`.
- The package has no demo script; `tests/relation.spec.ts` is the executable reference.

The package is deliberately thin: if a behavior is not an edge, a shape check, a derived query, or an event, it does not belong here. It was extracted from `@new-harness/subagent`, which used to own the parent-child tree and the depth map; that package now keeps only its activation nodes and delegates the tree here. Depth is the clearest example of the split: it was a stored `Map` in the subagent runtime, and it is now a derived quantity computed from edges on every call.

</details>
