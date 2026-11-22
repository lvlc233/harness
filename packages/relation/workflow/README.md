---
description: "The `workflow` relation kind and the `ctx.workflowRelation` queries behind it: dependency edges ordered `[upstream, downstream]`, several upstreams per node allowed, cycles rejected, and transitive `upstream` / `downstream` closure queries on top of `@new-harness/relation`."
kind: "package-reference"
---

# @new-harness/relation-workflow

English | [中文](README.zh.md)

## Summary

`@new-harness/relation-workflow` defines the `workflow` relation kind — one agent depends on another, where the first must run before the second — and provides `ctx.workflowRelation` with the two closure queries. It is a consumer of `@new-harness/relation`, not a core feature: mounting it calls `defineKind()` on the relation registry, and assertions are still created and retracted through `ctx.relations`.

Two participants, in `[upstream, downstream]` order. A node may have any number of upstreams and any number of downstreams, but the edges must stay acyclic, so the assertions always describe a DAG. Unlike [`relation-subagent`](../subagent/README.md), whose queries are one level deep, this package walks the edges: `upstream(agent)` and `downstream(agent)` return the full transitive closure. Scheduling, fan-out, joins, and running the workflow belong to a workflow execution package.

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

The service injects `relations`, and its constructor registers the kind on that registry, so it must be mounted after [`@new-harness/relation`](../../core/relation/README.md).

```text
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import RelationRegistry from '@new-harness/relation'
import WorkflowRelation, { WORKFLOW_RELATION } from '@new-harness/relation-workflow'

const ctx = new Context()
await ctx.use(AgentRegistry)
await ctx.use(RelationRegistry)
await ctx.use(WorkflowRelation) // defines 'workflow', provides ctx.workflowRelation
```

`WORKFLOW_RELATION` is the kind name as a constant. The exported `workflowKind(list)` builds the definition around a function returning the current assertions, which is how the cycle check reads the graph without the package caching it.

### Assert a dependency

```text
ctx.relations.relate(WORKFLOW_RELATION, [a, b])       // b depends on a
ctx.relations.relate(WORKFLOW_RELATION, [b, c])       // c depends on b
ctx.relations.relate(WORKFLOW_RELATION, [a, c])       // ok: a node may have several upstreams
ctx.relations.relate(WORKFLOW_RELATION, [c, a])       // RELATION_REJECTED: this edge would close a cycle
ctx.relations.relate(WORKFLOW_RELATION, [a])          // RELATION_REJECTED: exactly two participants
```

`relate()` returns the core `RelationHandle`, so `handle.dispose()` and `ctx.relations.unrelate(id)` remove a dependency like any other assertion. A rejected edge is never stored, so the graph stays a DAG after every failure.

### Query upstreams and downstreams

```text
ctx.workflowRelation.downstream(a) // [b, c] — transitive, deduplicated, sorted by id
ctx.workflowRelation.upstream(c)   // [a, b] — transitive, deduplicated, sorted by id
ctx.workflowRelation.upstream(a)   // [] when nothing depends before a
```

Both queries walk the whole graph on each call, so a retraction is reflected immediately. Results are transitive by design: `downstream(a)` includes nodes reached through several hops, not only direct successors. The queries return agent ids, not edges, so a result does not tell you which hop was direct; call `ctx.relations.list({ kind: WORKFLOW_RELATION })` when you need the edge list itself.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the package realizes the behavior above; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

The package owns no state. The kind definition is registered on `ctx.relations` and unwinds with this service's fiber; the cycle check receives the current assertions through the `list` function it was built with, and the two queries re-read `ctx.relations.list({ kind: 'workflow' })` on every call. The relation registry stays the single owner of assertions, so deduplication, events, immutability, and agent-disposal cleanup apply here exactly as they do elsewhere.

### Constraint: acyclic

`validate` rejects a participant count other than two, and then rejects an edge that would close a cycle. The check builds the existing upstream-to-downstream adjacency, walks forward from the new downstream, and fails if it reaches the new upstream; because the graph was acyclic before the edge, no other reachability case can produce a cycle. The failure is a plain `Error` from `validate` (`workflow relation "c" -> "a" would close a cycle`), which the core wraps as `RELATION_REJECTED`.

### Queries

`upstream(agent)` walks the edges backwards: from the current node it finds every assertion whose second participant is that node and continues from the first participant. `downstream(agent)` walks forward with the roles swapped. Both use a seen set and a work stack, so shared ancestors and diamonds are visited once, and both return a deduplicated, id-sorted, frozen array.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `WORKFLOW_RELATION`, `workflowKind()`, `WorkflowRelation` service with `upstream` / `downstream`, `ctx.workflowRelation` augmentation, default export |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [`src/index.ts`](src/index.ts) — the kind definition, the cycle check, the shared walk, and the two queries in one file.
- [`tests/workflow.spec.ts`](tests/workflow.spec.ts) — the three behavior contracts: kind registration on mount, transitive upstream/downstream queries, and multiple upstreams with cycle rejection.
- [`@new-harness/relation`](../../core/relation/README.md) — the registry this package asserts into.
- [`@new-harness/relation-subagent`](../subagent/README.md) — the single-parent ordered kind, whose queries deliberately stop at direct children.

-----

<a id="model-experience"></a>
## Model Experience

This package produces no model requests. What the model sees is decided by the loop or the workflow execution package, not by this package.

### What the model sees

Nothing directly. A dependency edge is an ordered id pair; whether a loop renders the DAG as a plan in a prompt, uses it to order tool calls, or ignores it is decided above this package.

### Token effect

None. The package returns agent ids and sends nothing.

### KV Cache effect

None. No prompt prefix, no history, and no cache state are held here.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

These are current constraints of the contract, not a task backlog.

- **A DAG is not a run.** The edges record ordering, and nothing here schedules, starts, retries, or joins agents; a workflow execution package runs the graph the edges describe.
- **No ordering among upstreams.** Several upstreams of one node are a set; there is no sequence, no priority, and no fan-in policy. Attributes are stored by the core and never interpreted here.
- **Results do not distinguish distance.** `upstream` and `downstream` return ids without depth or edge information, so a direct successor and a distant one look the same.
- **Queries recompute every call.** Each call walks the full `workflow` set; there is no adjacency index and no cached closure.
- **The cycle check only sees this registry.** Edges asserted under a different kind, or into a different `ctx.relations`, are invisible to it.
- **Participants are not checked against the agent registry.** `relate()` accepts any branded id, so a workflow can name an agent that does not exist.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- `npm run check` — TypeScript plus the export JSDoc gate.
- `npm test` — contract tests under `packages/**/tests/*.spec.ts`.

The package is the ordered, multi-parent reference consumer of the relation core: one kind, one acyclicity check, two closure walks. Execution belongs to a workflow package built on this vocabulary, not here.

</details>
