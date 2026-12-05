---
description: "The `SessionPersistence` service behind `ctx.sessionPersistence`: append record events to JSONL, restore by session id, find the latest session, and flush pending writes."
kind: "package-reference"
---

# @new-harness/session-persistence-jsonl

English | [中文](README.zh.md)

## Summary

`@new-harness/session-persistence-jsonl` provides `ctx.sessionPersistence`. It writes every committed record event to `<home>/sessions/<sessionId>.jsonl`, restores a record from that file with `ctx.records.restore()`, finds the latest session, and flushes pending writes. Session metadata (title, createdAt, preset/provider/model/reasoningEffort, the plan-mode flag `plan`, and the optional token budget `budget`) is stored in the header next to the format version, record id, record meta, and hidden ranges. Every following line is one event. A partially written final line is ignored on restore. `readSessionEvents(home, id)` reads events without opening a session; `forkSession(home, id, { at? })` copies a prefix into a new session (model selection, plan mode and the token budget included), defaulting to the last `turn/end` boundary.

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
import { Context } from 'cordis'
import RecordStore from '@new-harness/record'
import SessionPersistence from '@new-harness/session-persistence-jsonl'

const ctx = new Context()
await ctx.use(RecordStore)
const persistence = new SessionPersistence(ctx, { home: '<harness home>' })

const opened = await persistence.open()          // new session
opened.record.append('user/message', { content: 'hello' })
await persistence.flush()

const sessionId = opened.sessionId
// later, in a new process:
const restored = await persistence.open(sessionId)
restored.record.deriveMessages()
```

`open(id?)` restores when the file exists, otherwise creates the file and record. `latest()` returns the most recently modified session id. `list()` returns ids newest first. `flush()` waits for all pending appends.

The package also exports `listSessions(home)`: it reads session files without creating a context and returns `{ id, updatedAt, title?, preview?, provider?, model?, reasoningEffort?, plan, preset?, skeleton?, parent? }`, where `preview` is the first user message flattened to one line, provider/model/reasoningEffort are the session's current model selection, and `plan` is the plan-mode flag (explicitly `false` too) — so a client list can show the model and plan mode without opening the session body. `setTitle(id, title)` writes a sidecar `<id>.meta.json`; `listSessions` prefers the explicit title. The CLI `sessions` command uses both.

`forkSession(home, id, options)` copies an event prefix into a new session and returns its id. `options.atSeq` is an **inclusive** event seq and may point inside an open turn; a nonexistent event throws `RangeError`. Without `atSeq` it keeps the old behavior — copy through the last `turn/end` (trailing events are not copied). The legacy `options.at` (exclusive) still exists, and the two cannot be combined. The child header records the inheritance marker at write time as `meta: { forkedFrom: source recordId, inheritedEventCount: prefix length }`; no synthetic events are appended, and `hidden` keeps only ranges fully inside the prefix. `forkSession` neither opens nor activates the child, and never modifies the source file.

## Understand the implementation

The service subscribes to `record/append` and queues one append per file, so writes never interleave. Opening an existing file parses the header and events, validates `seq` and `type`, and calls `ctx.records.restore()` with the original events, meta, and hidden ranges. Opening an already-live record returns it without reading the file again.

Right after restoring, `open()` calls `repairDanglingToolCalls(record)`: a recorded tool call with no result gets a `TOOL_OUTCOME_UNKNOWN:` `tool/result` (`isError: true`), and the repair is flushed into the file before `open()` returns. If that flush fails, `open()` fails instead of handing out a session that was only repaired in memory. A normal session appends nothing. The checkpoints themselves are driven by the loop; this backend only supplies `flush()` as the durability barrier, and its append queue plus flush guarantee committed events are on disk when flush resolves.

This backend guarantees "committed work is not lost", not "external side effects happen exactly once"; an unfinished assistant stream may never have become an event, and an interrupted tool call recovers as the unknown result above — no replay, no automatic retry.

### Atomic writes and locks

Session-header updates (`updateMeta` / `setTitle`) are a read-merge-write of the whole JSONL: they take a cross-process write lock on `<home>/sessions/<id>.jsonl.lock`, read the current header under that lock, merge the patch, and replace the file with `writeFileAtomic()` (same-directory temp file + rename). Two processes therefore cannot overwrite each other from a stale header, and readers never see half a JSONL file; a failed write keeps the original and cleans up the temp file. Session event appends remain ordered appends under the single-writer assumption and do **not** take this lock — concurrent appends to one session from multiple processes are outside this backend's guarantee. New session files and forked session files are written atomically too. See [`@new-harness/atomic-write`](../../util/atomic-write/README.md) for the primitives.

## Further Exploration

- [`@new-harness/session-persistence`](../persistence/README.md) — the service definition this package implements.
- [`@new-harness/record`](../../core/record/README.md) — event log, projections, deriveMessages, restore.
- [`@new-harness/home-paths`](../../util/home-paths/README.md) — session file layout.

## Model Experience

### What the model sees

Nothing directly; restored events become the model history through `deriveMessages()`.

### Token effect

None; the same events produce the same messages.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **One record per file.** No compaction, indexing, or multi-record bundles.
- **No atomic rename.** A crash can leave a partial final line; it is ignored, not repaired.
- **Hidden ranges are stored in the header.** Replacing surfaces after restore is not replayed as an event.
- **One format version, no migration.** `SESSION_FORMAT_VERSION` is `2`; a file with any other version is rejected with `session format version N; this build reads version 2 and does not migrate`. There is no sidecar metadata path for new writes, and `sessionMetaFile()` remains only so the CLI can clean up old v1 files. The version is bumped only when a real format change ships with data worth preserving; at that point migration is added with the bump.
- **No file locking.** Concurrent writers to one session are undefined.

## Dev Note

Persistence is deliberately outside `record`: the log does not know about files, and the writer only consumes events plus the `restore()` seam. This keeps the in-memory log testable and the file format replaceable.
