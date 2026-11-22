---
description: "The `team` relation kind and the `ctx.teamRelation` queries behind it: membership edges ordered `[team, member]`, exactly two participants with no cardinality limit in either direction, and `membersOf` / `teamsOf` on top of `@new-harness/relation`."
kind: "package-reference"
---

# @new-harness/relation-team

English | [中文](README.zh.md)

## Summary

`@new-harness/relation-team` defines the `team` relation kind — an agent is a member of a team agent — and provides `ctx.teamRelation` with the two membership queries. It is a consumer of `@new-harness/relation`, not a core feature: mounting it calls `defineKind()` on the relation registry, and assertions are still created and retracted through `ctx.relations`.

Two participants, in `[team, member]` order, and nothing else is restricted: a team may have any number of members, and a member may belong to any number of teams. The shared task board, task claiming, and collaborative work that a team actually does belong to a team capability package; this package only records who belongs where.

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

The service injects `relations`, and its constructor registers `TEAM_KIND` on that registry, so it must be mounted after [`@new-harness/relation`](../../core/relation/README.md).

```text
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import RelationRegistry from '@new-harness/relation'
import TeamRelation, { TEAM_RELATION } from '@new-harness/relation-team'

const ctx = new Context()
await ctx.use(AgentRegistry)
await ctx.use(RelationRegistry)
await ctx.use(TeamRelation) // defines 'team', provides ctx.teamRelation
```

`TEAM_RELATION` is the kind name as a constant, and `TEAM_KIND` is the definition itself, exported so another package can register the same vocabulary on a different registry or reuse it in a test.

### Assert a membership

```text
ctx.relations.relate(TEAM_RELATION, [teamA, member])   // ok
ctx.relations.relate(TEAM_RELATION, [teamB, member])   // ok: a member may belong to several teams
ctx.relations.relate(TEAM_RELATION, [teamA, second])   // ok: a team may have several members
ctx.relations.relate(TEAM_RELATION, [teamA, member])   // RELATION_DUPLICATE: same kind, same order
ctx.relations.relate(TEAM_RELATION, [teamA])           // RELATION_REJECTED: exactly two participants
```

The order is the contract. Reversing it is not rejected — `[member, teamA]` is a well-formed `team` assertion — but it then reads as "teamA is a member of member", and `membersOf(member)` will report it that way. Assertions are retracted with `handle.dispose()` or `ctx.relations.unrelate(id)`, like any other kind.

### Query members and teams

```text
ctx.teamRelation.membersOf(team)  // readonly AgentId[], members, sorted by id
ctx.teamRelation.teamsOf(member)  // readonly AgentId[], teams, sorted by id
```

Both read the live registry, deduplicate, sort, and freeze the result, so a retraction is reflected on the next call. The queries are one level deep: `membersOf` does not expand nested teams, and `teamsOf` does not walk up a hierarchy.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the package realizes the behavior above; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

The package holds no assertion state. `TEAM_KIND` is a constant definition with a two-line `validate`; the service registers it and the two queries filter `ctx.relations.list({ kind: 'team' })`. Membership therefore inherits everything the core provides — deduplication, events, immutability, and removal when a participant agent is disposed — without re-implementing any of it.

### Constraints

`validate` checks one thing: the participant count is exactly two. There is no single-team rule, no single-membership rule, no nesting rule, and no acyclicity rule; a team is just an agent id used as the first participant, so teams can contain agents that are themselves teams. Role, rank, and join time are not part of the vocabulary — attributes are stored frozen by the core and carry no meaning here.

### Queries

`membersOf(team)` takes the second participant of every `team` edge whose first participant is `team`; `teamsOf(member)` takes the first participant of every edge whose second participant is `member`. Both deduplicate through a `Set`, sort, and freeze.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `TEAM_RELATION`, `TEAM_KIND`, `TeamRelation` service, `ctx.teamRelation` augmentation, default export |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [`src/index.ts`](src/index.ts) — the kind constant, the arity check, and the two membership queries in one file.
- [`tests/team.spec.ts`](tests/team.spec.ts) — the three behavior contracts: kind registration on mount, several members per team, and one member in several teams.
- [`@new-harness/relation`](../../core/relation/README.md) — the registry this package asserts into.
- [`@new-harness/relation-subagent`](../subagent/README.md) — the ordered counterpart that adds single-parent and acyclicity constraints this kind deliberately lacks.

-----

<a id="model-experience"></a>
## Model Experience

This package produces no model requests. What the model sees is decided by the loop or the team package, not by this package.

### What the model sees

Nothing directly. A membership edge is an id pair; whether a loop renders it as a roster in a prompt or uses it to route a task is decided above this package.

### Token effect

None. The package returns agent ids and sends nothing.

### KV Cache effect

None. No prompt prefix, no history, and no cache state are held here.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

These are current constraints of the contract, not a task backlog.

- **Membership is not collaboration.** The edge records that an agent belongs to a team. No task board, no claiming, no messaging, and no shared state come with it.
- **Order is a convention, not an enforced direction.** Only arity is validated, so `[member, team]` is accepted and then read backwards by every query.
- **No nesting rules.** A team can be asserted as a member of another team, and nothing detects a nesting cycle; the queries stay one level deep either way.
- **No roles or metadata beyond attributes.** Rank, permissions, and join time are not modeled; attributes are stored by the core and never interpreted here.
- **Participants are not checked against the agent registry.** `relate()` accepts any branded id, so a membership can name an agent that does not exist.
- **Query cost grows with the edge count.** Each call filters the whole `team` set; there is no per-team index.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- `npm run check` — TypeScript plus the export JSDoc gate.
- `npm test` — contract tests under `packages/**/tests/*.spec.ts`.

The package is the least constrained reference consumer of the relation core: one kind, one arity check, two queries. Collaboration features belong to a team package built on this vocabulary, not here.

</details>
