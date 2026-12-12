---
description: "Session persistence service definition (ctx.sessionPersistence): open or restore a record, update session metadata, list sessions, and flush pending writes."
kind: "package-reference"
---

# @new-harness/session-persistence

English | [中文](README.zh.md)

## Summary

`@new-harness/session-persistence` declares `ctx.sessionPersistence`. It is a seam, not a store: the abstract `SessionPersistenceService` fixes the seven methods consumers may call — `open`, `handOver`, `setTitle`, `updateMeta`, `latest`, `list`, and `flush` — and a backend package implements it. `OpenedSession` carries the restored `record`, its `sessionId`, and whether this open created it; it deliberately has no file path, because where a session lives is the backend's business. `flush()` is only a barrier that drains the serial chain: the commit point already sits on `record.append()`, a failed write rejects on the spot, so there is no lagging failure to report. The loop's checkpoint barrier still awaits it. Write ownership is part of the seam: `open()` takes a lifecycle lease on the session file and a second writer fails loudly; taking over an open session is explicit (`open(id, { takeOver })` or `handOver(id, to)`). The seam also exports `repairDanglingToolCalls(record)`: on recovery it turns a recorded tool call with no `tool/result` into an explicit `isError: true` result: `TOOL_OUTCOME_UNKNOWN:` when the call had a `tool/call` (it may have run — verify before retrying) and `TOOL_NOT_STARTED:` when it never started (retrying is safe).

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations](#known-limitations)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Consumers import types from the seam, never from a backend:

```text
import { normalizeSessionBudget } from '@new-harness/session-persistence'
import type { OpenedSession, SessionMeta } from '@new-harness/session-persistence'

const opened: OpenedSession = await ctx.sessionPersistence.open(sessionId)
await ctx.sessionPersistence.updateMeta(opened.sessionId, { title: 'Named' })
const budget = normalizeSessionBudget({ maxTotalTokens: 100_000 }) // validates and freezes
await ctx.sessionPersistence.updateMeta(opened.sessionId, { budget })
await ctx.sessionPersistence.updateMeta(opened.sessionId, { budget: undefined }) // clears it
await ctx.sessionPersistence.flush()
```

A backend extends the abstract class and keeps the service key:

```text
import { SessionPersistenceService } from '@new-harness/session-persistence'

class MyStore extends SessionPersistenceService {
  async open(sessionId?: string) { /* ... */ }
  async setTitle(sessionId: string, title: string) { /* ... */ }
  async updateMeta(sessionId: string, patch: Partial<SessionMeta>) { /* ... */ }
  async latest() { /* ... */ }
  async list() { /* ... */ }
  async flush() { /* ... */ }
}
```

## Understand the implementation

The base class constructor registers the service under the fixed key `'sessionPersistence'`, so every provider answers `ctx.sessionPersistence`. The class holds no state and performs no I/O; subclasses keep their own fields and constructors (a path, a connection pool, an in-memory table). `open()` is the only method that may create a session: with no id it creates one, with an id it restores the existing session, `options.mustExist: true` makes a missing id an error instead of a silent new session (the resume path uses it), and `options.takeOver` names the service that currently holds write ownership in this process so `handOver` moves the record and the ownership together. `open()` is pure read and appends no events. `flush()` is part of the contract: the harness flushes on dispose, and it waits for every in-flight commit and header rewrite.

The `provider` / `model` / `reasoningEffort` fields on `SessionMeta` are the **session's current model selection**: provider and model are written at creation, and a runtime switch has the assembly layer overwrite all three through `updateMeta()` (omitting `reasoningEffort` clears the session-level override). Restoring a session reads them back as the selection; `title`, `createdAt` and `parent` are the other metadata persisted with the header. `mode` is the Agent mode id the session runs (written at creation, or when the entrance explicitly selects a different mode, and restored as a layer above the entrance default); a resumed current-format session always has it, and a missing mode is an error, not a `react` fallback. `budget` is the optional session token budget (`{ maxInputTokens?, maxOutputTokens?, maxTotalTokens }`): the seam ships `normalizeSessionBudget()` so every consumer validates the same shape (unknown fields, missing `maxTotalTokens`, non-positive integers are rejected), and the assembly layer persists it through `updateMeta()` on create/update. Clearing is passing `budget: undefined`; a backend may serialize the merged metadata however it likes, and a backend that omits the field means "no budget".

### Recovery repair

`repairDanglingToolCalls(record)` scans a record: an `assistant/message.toolCalls` entry with no answering `tool/result` gets a new `tool/result` with the same `callId` and `isError: true`. The content follows the `tool/call` evidence: with a `tool/call` for that `callId` it starts with `TOOL_OUTCOME_UNKNOWN:` and says not to retry automatically and to verify side effects first; without one it starts with `TOOL_NOT_STARTED:` and says retrying is safe. Calls that already have results are untouched, and repeated scans are idempotent. `open()` writes no events: the loop calls it before a new turn, which covers both recovery and an in-process failure.

This is a **record completeness** repair, not exactly-once side effects: the checkpoint only guarantees that work written to the record is not lost; whether a tool really ran, or whether its external effect happened, cannot be proven from the record. An `outcome-unknown` result is therefore neither replayed nor retried; a `not-started` one never had an effect to replay.

## Further Exploration

- [`@new-harness/session-persistence-jsonl`](../persistence-jsonl/README.md) — the JSONL backend that implements this seam.
- [`@new-harness/session-title`](../title/README.md) — derives a title from the first user message and calls `setTitle`.
- [`@new-harness/bundle-core`](../../bundle/core/README.md) — mounts the service and reads the session id through it.

## Model Experience

### What the model sees

Nothing directly. Restored events reach the model through the record's `deriveMessages()`, and titles appear only in UI surfaces.

### Token effect

None; the seam adds no prompt content.

### KV Cache effect

None.

## Known Limitations

- **No file location in the contract.** Callers that need a path must downcast to their backend's type; the seam keeps path handling out of consumers.
- **No pagination.** `list()` returns every session id; a store with many sessions decides its own ordering cost.
- **No fork/export helpers.** Copying a prefix of a session is a backend function (`forkSession` in the JSONL package), not part of the service.
- **No concurrency contract.** The seam does not say what happens when two writers open the same session.
- **No migration hook.** A backend with an old format must fail loudly rather than migrate through this interface.

## Dev Note

The seam exists so the agent layer can open a session without importing the JSONL implementation. Keeping `file` out of `OpenedSession` is what makes that separation real: the moment the contract names a file, every consumer starts depending on the storage layout.
