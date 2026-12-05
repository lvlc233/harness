---
description: "Agent-to-agent messages: direct and sibling-broadcast delivery gated by the agent-relation tree, per-agent inbox offsets, session-record audit, and pre-step injection that never wakes a model."
kind: "package-reference"
---

# @new-harness/agent-messages

English | [中文](README.zh.md)

## Summary

`@new-harness/agent-messages` adds a sibling/broadcast channel next to parent→child delegation. It registers `ctx.agentMessages` and mounts three tools: `agent_send`, `agent_broadcast`, `agent_inbox`. Delivery is gated by the runtime single-parent tree from `ctx.agentRelations`: parent↔child and same-parent siblings can message each other; anything else is rejected with a reason, and an unknown agent is an error rather than a silent drop. A message never wakes the recipient model: it is queued as a pre-step injection (visible at the recipient's next step) and at the same time persisted in the recipient's inbox, which `agent_inbox` reads by offset. Every message is also mirrored as an `agent/message` event into the sending session's record for audit; that event has no projection, so it never enters any model history.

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

```text
import { mountAgentMessages } from '@new-harness/agent-messages'

const dispose = mountAgentMessages(ctx, { home })   // ctx.agents, ctx.agentRelations and ctx.tools must be mounted
dispose()
```

Options:

| option | meaning |
|---|---|
| `home` | harness home; durable inboxes live in `<home>/agent-messages/` |
| `maxTextChars` | per-message limit in code points (default 4000); longer text is rejected, never truncated |
| `inboxLimit` | default page size for `agent_inbox` (default 20) |
| `maxInboxLimit` | hard cap for a requested page size (default 50; must be ≥ `inboxLimit`) |

Tools:

| tool | parameters | result |
|---|---|---|
| `agent_send` | `to` (agent id), `text` | one line: `message <id>  from=<from> to=<to>  kind=direct  delivered=<bool>  recorded=<bool>` |
| `agent_broadcast` | `text` | header `broadcast <id>  from=<from>  recipients=N`, then `-> <to>  message=<id>  delivered=<bool>  recorded=<bool>` per sibling |
| `agent_inbox` | optional `offset`, `limit` | header `inbox <agent>  offset=<o> next=<n> total=<t>`, then one block per message (`[i] from=… kind=… at=…` plus the indented text); `(no messages)` when empty |

Service `ctx.agentMessages` exposes the same operations as typed methods: `send(from, to, text)`, `broadcast(from, text)`, `inbox(agent, { offset?, limit? })`, plus `storeDir`. `send`/`broadcast` require live agents (the tree is a runtime graph); `inbox` deliberately does not, so a restarted harness can read a durable inbox by id and an id with no journal simply returns an empty page.

The calling agent is always resolved from the tool execution context (`context.agent`); a `from` field in the model's arguments is ignored. A tool call outside an agent context fails with `this tool must be called by an agent`.

## Understand the implementation

**Permission model.** The only authority is `ctx.agentRelations` (the runtime single-parent tree). `send`/`broadcast` first require both endpoints to be live agents (`unknown agent "x": it is not live in this harness`), reject self messages, and then allow exactly three shapes: sender is the target's parent, sender is the target's child, or both share the same parent. Everything else fails with `agent "a" cannot message "b": they are in different trees (allowed: parent/child or a shared parent)`. Broadcast is one level only: every live direct sibling of the sender (same parent) except the sender. A root agent (no parent) therefore has no siblings and `broadcast` fails with `has no parent`; a parent with no other live children fails with `no live siblings`. Empty success is never returned for those cases.

**Send flow.** Validate text and permissions → build the message → append it to the recipient's durable inbox → try to queue a pre-step injection → mirror an `agent/message` event into the sender's session record (or the nearest ancestor that has one). The inbox write happens before the record mirror so a failing audit never loses a delivered message; `recorded: false` reports that the audit event could not be written, and the message is still in the inbox.

**Delivery semantics.** A message does two independent things:

- **Pre-step injection (push).** If the recipient is a live agent whose runtime handle is reachable, the service calls `handle.inject({ content, source: 'agent-message' })`. Injection does not wake the agent, does not change its phase, and does not emit `agent/inbox`. The loop drains it with `host.takeInjected()` at the start of the recipient's next step; content is `[agent message] from=<from> to=<to> kind=<kind> id=<id>` followed by the text. `delivered: true` means "queued", not "the model read it" — an agent disposed or cancelled before its next step never consumes it.
- **Inbox (pull).** Every message is appended to the recipient's inbox regardless of injection. `agent_inbox` reads by absolute offset: reading is idempotent and consumes nothing, so the same offset returns the same page. `nextOffset` is `offset + returned`, capped at `total`; `offset >= total` returns an empty page. Because injection and inbox are separate paths, the same message can be seen twice (once injected, once pulled from an offset before it); the model is expected to advance its offset. Broadcast produces one message per sibling, each with its own id but a shared `broadcastId`.

**Persistence.** Two real stores:

- **Durable inbox** at `<home>/agent-messages/<encoded-agent-id>.jsonl`, one JSON message per line. The line index is the offset, so a new process can mount the service with the same `home` and read the same inbox by offset. Writes to one file are serialized through an append chain. A line that is not a valid message (for example a crash-truncated append) is reported with file and line number instead of being skipped: silently losing history would be worse than a visible error.
- **Session record mirror** as `agent/message` (`id`, `from`, `to`, `kind`, `text`, `createdAt`, optional `broadcastId`) appended to the sending agent's record. Subagents usually have no `sessionId` of their own, so the service walks ancestors and uses the nearest session-bound one; this keeps the whole parent/child exchange auditable in the root session. The event has no projection, so `deriveMessages()` and request rebuilding ignore it: it never appears in any agent's model history.

**Why two stores.** The record is the session audit trail and is naturally scoped to a session, but only session-bound agents have one, so it cannot be the addressable inbox for every agent id. The journal is keyed directly by agent id (including subagents and fake ids) and gives the exact offset semantics inbox needs. The cost is that message content is stored twice (journal + record event); that trade-off is deliberate and visible in the Known Limitations.

**Handle reachability.** `ctx.agents.get(id)` returns the public `Agent` view; the current runtime exposes `handle` on that same object, which the service reads structurally. If a future runtime hides it, injection is unavailable (`delivered: false`) while the durable inbox path keeps working — the tool result tells the caller which happened instead of pretending.

**Limits and errors.** Text is measured in code points and rejected over `maxTextChars` (no truncation, no partial send). Inbox pages default to `inboxLimit` and are capped at `maxInboxLimit`. Offset/limit must be non-negative/positive integers. Unknown targets, self messages, cross-tree messages, missing parent/siblings for broadcast, missing relation service, and malformed inbox lines all throw with an explicit reason.

## Further Exploration

- [`@new-harness/agent`](../../core/agent/README.md) — `Agent`, `AgentHandle.inject`, the registry and its phases.
- [`@new-harness/agent-relation`](../relation/README.md) — the single-parent tree this package trusts.
- [`@new-harness/record`](../../core/record/README.md) — `RecordEventMap` augmentation and the `agent/message` audit event.
- [`@new-harness/tools`](../../core/tools/README.md) — the registry these three tools mount into.

## Model Experience

### What the model sees

Three tools. `agent_send` and `agent_broadcast` report per-recipient `delivered`/`recorded` flags; `agent_inbox` shows offsets, totals and message text. Messages also arrive as a pre-step injection prefixed with `[agent message] from=… to=… kind=… id=…`, so the model can tell them apart from user input. The tools reject a forged `from`: the caller is always the agent in whose turn the tool runs.

### Token effect

Send/broadcast output is one line per recipient; an inbox page returns at most `maxInboxLimit` messages, each bounded by `maxTextChars`. Injected content is one message text plus a one-line header at the next step.

### KV Cache effect

None by itself; injections change the next request's assembled messages in the normal way (the loop adds them before the last user message).

## Known Limitations and Deferred Work

- **Two stores, no dedup.** The same text is in the durable inbox journal and in the `agent/message` record event; there is no compaction, retention or per-agent quota, so journals grow until removed manually.
- **Record mirror depends on a session-bound agent.** A subagent without its own session writes into the nearest ancestor's record; a tree with no session-bound agent records nothing (`recorded: false`) even though the inbox persists.
- **Injection can be queued but never consumed.** `delivered: true` means "enqueued before the next step"; if the recipient is disposed or cancelled first, the injection is discarded. The inbox still has the message.
- **No at-least-once model delivery or acknowledgement.** There is no ack, resend or unread marker; read state is only the caller's offset, so an agent that never pulls and never steps simply does not see new messages.
- **Handle reachability is a runtime detail.** Injection relies on the runtime exposing `handle` on the `Agent` object; if that changes, messages still persist and are readable but are never pushed.
- **Broadcast is siblings-only and one level.** No ancestor/descendant fan-out, no explicit recipient list, no named groups, no dedup across repeated broadcasts.
- **No wake and no events.** Messages do not start a turn; there is no UI notification event beyond the persisted record line.
- **Text only.** No attachments, images, structured payloads or encryption; the journal is plain local files in the harness home.
- **Offsets are per-journal indices.** Deleting or editing a journal changes offsets; there is no stable cursor token.
- **One mount per context.** Mounting twice would register `agentMessages` twice.

## Dev Note

`tests/messaging.spec.ts` uses real `AgentRegistry`, `AgentRelationRegistry`, `ToolRegistry`, `RecordStore` and `SessionPersistence` with temporary directories, plus a fake driver that never takes input. The fake driver lets the tests assert the injection is queued (and consumed exactly once) without any model call: no `take()`, phase stays `idle`, no `agent/inbox` event. The tests cover parent/child/sibling direct messages, cross-tree/unknown/self rejection, sibling-only broadcast with a shared `broadcastId`, idempotent inbox offsets and page caps, text limits, the record audit event (and that `deriveMessages()` stays empty), a re-mounted context reading the durable inbox after the first one is disposed, and tool-level `from` resolution with a forged `from` ignored.

The package deliberately does not modify `@new-harness/agent` or `@new-harness/loop`: pre-step injection is the existing `AgentHandle.inject` contract, and the record event is an interface augmentation, so the feature composes with the runtime instead of adding a second delivery path inside it.
