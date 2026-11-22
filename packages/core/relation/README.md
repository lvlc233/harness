---
description: "The `RelationRegistry` service behind `ctx.relations`: kind definitions, immutable relation assertions between agents, `kind`/`participant` queries, the `relation/asserted` and `relation/retracted` events, and automatic retraction when a participant agent is disposed."
kind: "package-reference"
---

# @new-harness/relation

English | [中文](README.zh.md)

## Summary

`@new-harness/relation` provides `ctx.relations` — a `RelationRegistry` service that stores relation assertions between agents and indexes them by a caller-defined kind. One assertion states that a set of agents, under one kind, with optional attributes, are related; it carries its own `relation-<n>` id, the kind name, the participant list in caller order, the frozen attributes if any, and the millisecond timestamp at which it was asserted.

The package attaches no shape to that statement. There is no from/to field, no direction, no cardinality limit, no acyclicity rule, no traversal, and no built-in kind: whether `[A, B]` means "A is the parent of B", "B is a member of A", or "A must run before B" is decided entirely by the package that defines the kind, in its `validate` hook and in its queries. The registry owns identity, deduplication (same kind plus same participant order), filtering, the two events, and cleanup when an agent is disposed. It persists nothing, calls no model, and executes nothing.

It injects `agents`, so `@new-harness/agent` must be mounted first, and a kind must be defined before it can be used: `relate()` on an undefined kind rejects with `RELATION_UNKNOWN_KIND`, and mounting the service alone defines nothing.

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

### Mount the service before any kind package

`RelationRegistry` extends Cordis `Service`, registers itself as `ctx.relations`, and is the package default export. It declares `static inject = ['agents']` because it listens for `agent/disposed` on its own fiber and retracts every assertion that names the disposed agent.

```text
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import RelationRegistry from '@new-harness/relation'

const ctx = new Context()
await ctx.use(AgentRegistry)    // provides ctx.agents; the registry injects it
await ctx.use(RelationRegistry) // provides ctx.relations; defines no kind
```

Mounting starts nothing and defines no relation type. The three relation packages — [`@new-harness/relation-subagent`](../../relation/subagent/README.md), [`@new-harness/relation-team`](../../relation/team/README.md), and [`@new-harness/relation-workflow`](../../relation/workflow/README.md) — are consumers that each call `defineKind()` on mount, so they must be mounted after this service.

### Define a relation kind

`defineKind(kind)` takes `{ name, description?, validate? }`. The name must be a non-empty string without whitespace, otherwise the call throws `RELATION_INVALID`. The definition is stored as a frozen copy, and `kinds()` returns all definitions as a frozen array sorted by name.

```text
const disposeKind = ctx.relations.defineKind({
  name: 'project',
  description: 'the agent belongs to a project',
  validate(participants, attributes) {
    if (participants.length !== 2) throw new Error('project relation needs exactly two participants')
  },
})

ctx.relations.kinds() // readonly RelationKind[], sorted by name
disposeKind()         // restores the previous definition, if any
```

The returned disposer restores the definition it replaced, or removes the kind when there was none; it only undoes its own registration, so disposing an older definition never removes a newer one that overwrote it. Definitions are registered on the context where the service is mounted, so they unwind with the plugin that owns that context.

Redefining a name only affects assertions created afterwards. Existing assertions keep their stored kind string and are never re-validated.

### Assert, read, and retract relations

`relate(kind, participants, options?)` takes a non-empty array of agent ids and returns a `RelationHandle` with `id`, `relation`, and `dispose()`. Participants may be unary, binary, or n-ary, they must be unique within the array, and their order is preserved verbatim because only the kind knows what that order means. `options.attributes` is stored as a frozen shallow copy.

```text
const handle = ctx.relations.relate('project', [owner, worker], {
  attributes: { role: 'owner' },
})

handle.id         // 'relation-1', monotonic per registry
handle.relation   // frozen: id, kind, participants, attributes?, at
handle.dispose()  // retracts once; a second call is a no-op

ctx.relations.get(handle.id)                // Relation | undefined
ctx.relations.unrelate(handle.id)           // true the first time, false after
ctx.relations.list({ kind: 'project' })     // readonly Relation[]
ctx.relations.list({ participant: worker }) // every assertion naming worker
```

An assertion is immutable: the relation object, its participant array, and its attributes are all frozen. To change one, retract it and assert the next version. `get()` returns `undefined` for an unknown id, `unrelate()` returns `false` instead of throwing when the assertion is already gone, and `list()` returns everything when the query is empty, sorted by creation time and then id, as a frozen array. When `attributes` is omitted, the stored assertion has no `attributes` key at all.

### Observe events

```text
ctx.on('relation/asserted', (relation) => {})
ctx.on('relation/retracted', (relation) => {})
```

Both events are emitted on the service context with the assertion as the only argument. `relation/retracted` fires for `handle.dispose()`, for `unrelate()`, and for the automatic retraction that follows `agent/disposed`. Defining, redefining, or disposing a kind emits nothing, and neither does a query.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the package realizes the behavior above; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

The registry knows three things: which kinds are defined (a map by name), which assertions exist (a map by id), and which assertion owns a given kind-plus-participant sequence (a dedup index). That is the whole of the state. Everything that calls a relation a tree, a graph, a DAG, a set, or a delegation is a kind package that reads `list({ kind })` and applies its own rule.

Two mechanisms keep the seam narrow. A `validate` hook on the kind runs before the assertion is inserted, so a kind package enforces arity, cardinality, and acyclicity without the core learning those words. And the query API filters only by `kind` and `participant`, so a kind package builds directed, transitive, or aggregate queries on top of it without the core growing a traversal engine.

### What an assertion is, and is not

```text
relation-1  kind=subagent  participants=[A, B]  → A delegated to B           (interpreted by relation-subagent)
relation-2  kind=team      participants=[T, M]  → M is a member of T         (interpreted by relation-team)
relation-3  kind=workflow  participants=[U, D]  → U must run before D        (interpreted by relation-workflow)
relation-4  kind=note       participants=[X]     → unary; whatever that kind says
```

The registry never reads `participants[0]` as "from" or `participants[1]` as "to". It does not know which end of an assertion is the parent, whether a node may have several parents, whether the edges form a cycle, or how many participants a kind ought to have. A unary assertion is legal, and so is a ten-participant one; a kind that wants to reject either does so in `validate`.

### Identity, deduplication, and ordering

Ids are `relation-<n>`, drawn from a per-registry counter and never reused after a retraction; `at` is the millisecond timestamp taken when the assertion is stored.

Deduplication uses the kind name plus the participant sequence, joined with a NUL separator, so the same agents in a different order are a different assertion:

```text
relate('team', [T, M])  -> ok
relate('team', [T, M])  -> RELATION_DUPLICATE
relate('team', [M, T])  -> ok, and the kind decides what the reversed order means
```

Attributes are not part of the dedup key. The same kind and the same participant sequence cannot be asserted twice with different attributes; retract the first assertion and assert the replacement. `list()` sorts by `at` and then by `id`, so the result follows creation order.

### Rejection and error codes

Checks run in a fixed order — kind name, kind lookup, participants, duplicate, then the kind's `validate` — so an invalid kind name reports `RELATION_INVALID` even when the kind is also undefined, and an undefined kind reports `RELATION_UNKNOWN_KIND` before participants are examined.

| Code | Raised when |
|---|---|
| `RELATION_INVALID` | the kind name is empty or contains whitespace; participants are not a non-empty array; a participant is not a non-empty string; the same participant appears twice |
| `RELATION_UNKNOWN_KIND` | `relate()` names a kind that was never defined |
| `RELATION_DUPLICATE` | an assertion with the same kind and the same participant sequence already exists |
| `RELATION_REJECTED` | the kind's `validate` hook threw; a `RelationError` thrown there keeps its own code and message |

All four arrive as `RelationError` with a stable `code` field. Callers branch on the code and never parse the message.

### Agent disposal cleanup

The constructor subscribes to `agent/disposed` on the service fiber. For each disposed agent it retracts every assertion whose participants include that agent, emitting `relation/retracted` once per retraction. This is the only automatic retraction path: `relate()` never checks that a participant exists or is a live agent, so an assertion can name an id that no agent owns, and nothing will clean it up until it is retracted explicitly.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `RelationRegistry` service: kind definitions, assertion table, dedup index, queries, events, `ctx.relations` augmentation, default export |
| [`src/types.ts`](src/types.ts) | `RelationId`, `Relation`, `RelationKind`, `RelationQuery`, `RelateOptions`, `RelationHandle`, `RelationErrorCode`, `RelationError` |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The package-level contract is enough for most consumers; read these when you need the surrounding mechanics or the design this package follows.

- [`src/index.ts`](src/index.ts) — definitions, assertions, dedup index, queries, events, and disposal cleanup in one file.
- [`src/types.ts`](src/types.ts) — the vocabulary, including the four error codes, with no behavior attached.
- [`tests/relation.spec.ts`](tests/relation.spec.ts) — the ten behavior contracts: kind definitions, assertion identity, deduplication, participant validation, attribute freezing, `validate` rejection, retraction, filtering, events, and agent-disposal cleanup.
- [`@new-harness/relation-subagent`](../../relation/subagent/README.md) — a kind package that adds a direction, a cardinality rule, and a cycle check on top of this contract.

-----

<a id="model-experience"></a>
## Model Experience

This package produces no model requests. What the model sees is decided by the loop, not by this package.

### What the model sees

Nothing directly. An assertion is bookkeeping between agents: an id, a kind name, agent ids, and opaque attributes. Whether a loop turns a few assertions into a prompt paragraph, a tool result, or nothing at all is the loop's decision; the package stores what it was given and never renders it.

### Token effect

None measured or produced here. The package does not count, truncate, or send tokens. Token cost depends on what a loop does with the assertions it reads.

### KV Cache effect

None. This package holds no prompt prefix, no message history, and no cache state. Any cache behavior belongs to the loop and the provider behind it.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

These are current constraints of the contract, not a task backlog.

- **No shape and no traversal.** The core has no from/to, no direction, no cardinality rule, no cycle detection, and no ancestors or descendants. Every one of those lives in a kind package, which means the core cannot answer "is this a tree" or "what is below this node" on its own.
- **Participants are not checked against the agent registry.** `relate()` accepts any branded `AgentId`, including one no live agent owns. Cleanup happens only when an agent is disposed, so a dangling participant keeps its assertion forever.
- **Deduplication ignores attributes.** The same kind and participant sequence cannot carry two different attribute sets; a change of attributes is a retract plus an assert, not an update.
- **Assertions are immutable.** There is no rename, no attribute edit, and no participant edit; change always means retract and re-assert, which also changes the id and the timestamp.
- **Kind definitions are process-local.** They live in memory on the mounting context and disappear when that plugin unloads; nothing is persisted, so every process that asserts a kind must define it.
- **Redefinition is shallow.** A renamed or re-shaped definition does not re-validate or rewrite assertions that already exist; they keep the old kind string and the old participants.
- **Events are service-global.** There is one `relation/asserted` and one `relation/retracted` channel for all kinds and all agents; filter on `relation.kind` or on the participant list yourself.
- **No persistence.** Assertions live in memory; nothing survives a restart or can be replayed.
- **No cap.** The assertion table and the dedup index are unbounded, and the methods are synchronous and return values directly.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- `npm run check` — TypeScript plus the export JSDoc gate.
- `npm test` — contract tests under `packages/**/tests/*.spec.ts`.

The package is the shape-neutral contract layer of the relation stack. Its job is to store what a kind package means without learning any of those meanings; the three relation packages under `packages/relation/` are the reference consumers, and the ten contract tests are the reference for the behavior described above.

</details>
