---
description: "The `subagent` relation kind and the `ctx.subagentRelation` queries behind it: delegation edges ordered `[parent, child]`, enforced single parent and acyclicity, `parentOf`, `childrenOf`, and the note that this is a consumer of `@new-harness/relation`, not a core feature."
kind: "package-reference"
---

# @new-harness/relation-subagent

English | [中文](README.zh.md)

## Summary

`@new-harness/relation-subagent` defines the `subagent` relation kind — one agent delegated work to another — and provides `ctx.subagentRelation` with the two directed queries. It is a consumer of `@new-harness/relation`, not a core feature: mounting it calls `defineKind()` on the relation registry with a `validate` hook, and assertions themselves are still created and retracted through `ctx.relations`. The package adds vocabulary, constraints, and queries, nothing else.

Two participants, in `[parent, child]` order. A child has at most one parent, and the resulting edges may not form a cycle. Both rules are checked by `validate` before an assertion is stored, so a rejected delegation leaves the registry unchanged and surfaces as `RELATION_REJECTED`. The package starts no agent, delivers no task, and observes no result; starting the child and handing work to it belongs to a delegation package built on this contract.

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

### Mount after the relation registry

The service injects `relations`, and its constructor defines the kind on the shared registry, so it must be mounted after [`@new-harness/relation`](../../core/relation/README.md).

```text
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import RelationRegistry from '@new-harness/relation'
import SubagentRelation, { SUBAGENT_RELATION } from '@new-harness/relation-subagent'

const ctx = new Context()
await ctx.use(AgentRegistry)
await ctx.use(RelationRegistry)
await ctx.use(SubagentRelation) // defines 'subagent', provides ctx.subagentRelation
```

`SUBAGENT_RELATION` is the kind name as a constant. The exported `subagentKind(list)` builds the same definition around a function that returns the current assertions, which is how `validate` reads registry state without the package keeping a copy of its own.

### Assert a delegation

```text
ctx.relations.relate(SUBAGENT_RELATION, [parent, child])       // participants are positional
ctx.relations.relate(SUBAGENT_RELATION, [parent, secondChild]) // ok: one parent, many children
ctx.relations.relate(SUBAGENT_RELATION, [otherParent, child])  // RELATION_REJECTED: child already has a parent
ctx.relations.relate(SUBAGENT_RELATION, [child, parent])       // RELATION_REJECTED: this edge would close a cycle
ctx.relations.relate(SUBAGENT_RELATION, [parent])              // RELATION_REJECTED: exactly two participants
```

`relate()` returns the core `RelationHandle`, so `handle.dispose()` and `ctx.relations.unrelate(id)` both retract the edge; deleting a delegation is the same operation as deleting any other assertion. Attributes are passed through to the core and stored frozen; this package never reads them.

### Query parents and children

```text
ctx.subagentRelation.parentOf(child)    // AgentId | undefined
ctx.subagentRelation.childrenOf(parent) // readonly AgentId[], direct children, sorted by id
```

Both queries read the live registry on every call, so a retraction is visible immediately. `childrenOf` returns direct children only, deduplicated and frozen; it does not walk the tree. `parentOf` returns one id because the kind forbids a second parent. There is no `descendants`, no `siblings`, and no `pathTo` — traversal is not part of this package.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the package realizes the behavior above; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

The package owns no state. The kind definition is registered on `ctx.relations` and unwinds with this service's fiber; `parentOf` and `childrenOf` are filters over `ctx.relations.list({ kind: 'subagent' })`. That arrangement is deliberate: the relation registry stays the single owner of assertions, so retraction, deduplication, events, and agent-disposal cleanup behave exactly as they do for any other kind.

### Constraints: single parent and acyclicity

`validate` rejects three things, in this order: a participant count other than two, a child that already appears as the second participant of an existing `subagent` edge, and an edge that would close a cycle. The cycle check builds the existing parent-to-child adjacency, walks forward from the new child, and fails if it reaches the new parent. Since the graph was acyclic before the edge, that walk is enough.

Both failures are plain `Error`s thrown from `validate`; the core wraps them as `RELATION_REJECTED` and keeps the message (`agent "c1" already has a subagent parent "p1"`, `subagent relation "p1" -> "c1" would close a cycle`). An assertion that fails validation is never stored, so neither the table nor the dedup index changes.

### Queries

`parentOf(child)` returns the first edge whose second participant is `child`, or `undefined`. `childrenOf(parent)` collects the second participant of every edge whose first participant is `parent`, deduplicates, sorts, and freezes the result. Both walk the full `subagent` set; there is no index beyond the core's kind filter.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `SUBAGENT_RELATION`, `subagentKind()`, `SubagentRelation` service, `ctx.subagentRelation` augmentation, default export |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [`src/index.ts`](src/index.ts) — the kind definition, the two constraint checks, and the two queries in one file.
- [`tests/subagent.spec.ts`](tests/subagent.spec.ts) — the three behavior contracts: kind registration on mount, parent/child queries, and the single-parent plus acyclicity rejections.
- [`@new-harness/relation`](../../core/relation/README.md) — the registry this package asserts into, including deduplication and agent-disposal cleanup.
- [`@new-harness/relation-workflow`](../workflow/README.md) — the other ordered kind, which allows several upstreams and computes transitive closures.

-----

<a id="model-experience"></a>
## Model Experience

This package produces no model requests. What the model sees is decided by the loop or the delegation package, not by this package.

### What the model sees

Nothing directly. The package contributes a kind name and a parent/child query; whether a delegation edge becomes text in a system prompt, a hand-off instruction, or nothing at all is decided above it.

### Token effect

None. The package neither counts nor sends tokens; it returns agent ids from the registry.

### KV Cache effect

None. No prompt prefix, no history, and no cache state are held here.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

These are current constraints of the contract, not a task backlog.

- **Delegation is not execution.** The edge records that a parent delegated to a child. Nothing here creates, starts, cancels, or observes the child, and retracting the edge does not dispose it.
- **No transitive queries.** `childrenOf` is direct children only; ancestors, descendants, depth, and paths are not modeled. Walk `childrenOf` yourself if you need a closure, and rely on the acyclicity check to make that walk terminate.
- **Single parent only.** A child cannot be delegated to by two parents; there is no multi-parent or DAG form of this kind. Use `workflow` edges or a different kind for that shape.
- **No lifecycle or role semantics.** Attributes are stored by the core and ignored here: no role, no priority, no task payload, no timestamps beyond the assertion's own `at`.
- **Participants are not checked against the agent registry.** `relate()` accepts any branded id, so an edge can name an agent that does not exist; it is removed only if some agent with the same id is disposed later.
- **Query cost grows with the edge count.** Each call filters the whole `subagent` set; there is no adjacency index.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- `npm run check` — TypeScript plus the export JSDoc gate.
- `npm test` — contract tests under `packages/**/tests/*.spec.ts`.

The package is the smallest reference consumer of the relation core: one kind, one `validate` rule pair, two queries. Keep it that way — scheduling, task delivery, and result collection belong to a delegation package, not here.

</details>
