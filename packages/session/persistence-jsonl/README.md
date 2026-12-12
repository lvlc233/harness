---
description: "The `SessionPersistence` service behind `ctx.sessionPersistence`: append record events to JSONL, restore by session id, find the latest session, and flush pending writes."
kind: "package-reference"
---

# @new-harness/session-persistence-jsonl

English | [中文](README.zh.md)

## Summary

`@new-harness/session-persistence-jsonl` provides `ctx.sessionPersistence`. It writes every committed record event to `<home>/sessions/<sessionId>.jsonl`, restores a record from that file with `ctx.records.restore()`, finds the latest session, and flushes pending writes. Session metadata (title, createdAt, provider/model/reasoningEffort, the Agent mode id `mode`, the parent id `parent`, and the optional token budget `budget`) is stored in the header next to the format version, record id and record meta. Every following line is one event. A partially written final line is ignored on restore. `readSessionEvents(home, id)` reads events without opening a session; `forkSession(home, id, { atSeq? })` copies a prefix into a new session (model selection, mode and the token budget included), defaulting to the last `turn/end` boundary.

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

`open(id?, options?)` restores when the file exists, otherwise creates the file and record; `options.mustExist` makes a missing file an error (the resume path uses it so a typo cannot silently create an empty session). `latest()` returns the most recently modified session id. `list()` returns ids newest first. `flush()` waits for all pending appends, then reports every append that failed since the previous flush as one `SessionWriteError` carrying each lost `sessionId:seq` plus the running total. Reported failures are cleared: rethrowing the same old error adds no information and would condemn a session that merely could not write for a moment, while the running total keeps "how many were lost" answerable.

The package also exports `listSessions(home)`: it reads session files without creating a context and returns `{ id, updatedAt, title?, preview?, provider?, model?, reasoningEffort?, parent?, error? }`, where `preview` is the first user message flattened to one line, provider/model/reasoningEffort are the session's current model selection. A file that cannot be read (corrupt JSONL, non-current format version) still appears in the list but carries `error` and none of the header-derived fields — it is never shown as a normal empty session. `setTitle(id, title)` merges the title into the header. The CLI `sessions` command uses this list.

`forkSession(home, id, options)` copies an event prefix into a new session and returns its id. `options.atSeq` is an **inclusive** event seq and may point inside an open turn; a nonexistent event throws `RangeError`. Without `atSeq` it copies through the last `turn/end` (trailing events are not copied). The child header records the inheritance marker at write time as `meta: { forkedFrom: source recordId, inheritedEventCount: prefix length }`; no synthetic events are appended. `forkSession` neither opens nor activates the child, and never modifies the source file.

## Understand the implementation

The service subscribes to `record/append` and queues one append per file, so writes never interleave. Opening an existing file parses the header and events, validates `seq`, `type` and the message-event payload shapes (via `ctx.records.restore()`), and restores the record with the original events and meta. Opening an already-live record returns it without reading the file again. A header whose `recordId` differs from the file name is rejected instead of being restored under the wrong id.

Right after restoring, `open()` calls `repairDanglingToolCalls(record)`: a requested tool call with no result and a `tool/call` gets a `TOOL_OUTCOME_UNKNOWN:` `tool/result` (`isError: true`, the call may have run), while one without a `tool/call` gets a `TOOL_NOT_STARTED:` result (`isError: true`, safe to retry); the repair is flushed into the file before `open()` returns. If that flush fails, `open()` fails instead of handing out a session that was only repaired in memory. A normal session appends nothing. The checkpoints themselves are driven by the loop; this backend only supplies `flush()` as the durability barrier, and its append queue plus flush guarantee committed events are on disk when flush resolves.

This backend guarantees "committed work is not lost", not "external side effects happen exactly once"; an unfinished assistant stream may never have become an event, and an interrupted tool call recovers as the unknown result above — no replay, no automatic retry.

### Atomic writes and locks

Session-header updates (`updateMeta` / `setTitle`) are a read-merge-write of the whole JSONL: they take a cross-process write lock on `<home>/sessions/<id>.jsonl.lock`, read the current header under that lock, merge the patch, and replace the file with `writeFileAtomic()` (same-directory temp file + rename). Event appends take the same lock before `appendFile()`, so a header rewrite cannot replace the file while another process is appending and lose that event; the in-process queue also keeps appends ordered. Two processes therefore cannot overwrite each other from a stale header, and readers never see half a JSONL file; a failed write keeps the original and cleans up the temp file. New session files and forked session files are written atomically too. An append failure is not lost: `flush()` reports it as a `SessionWriteError` naming the lost seq so the loop's checkpoint barrier fails the turn; it is reported once and cleared, so later appends are still attempted and the instance is not permanently condemned. See [`@new-harness/atomic-write`](../../util/atomic-write/README.md) for the primitives.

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

## Known Limitations

- **One record per file.** No compaction, indexing, or multi-record bundles.
- **A crash can leave a partial final line.** The next read ignores that line; committed lines are intact.
- **The header carries no history state.** A restored record sees exactly the events in the file; the header holds the format version, the record id, the fork meta and the session metadata.
- **One format version, no migration.** `SESSION_FORMAT_VERSION` is `3`, the version whose history is folded from replacement events (`compaction/prune`, `compaction/checkpoint`). A file with any other version is rejected with `session format version N; this build reads version 3 and does not migrate`, so upgrading to this build starts new sessions. There is no sidecar metadata path: titles and every other meta field live in the header.
- **Concurrent writers share one lock.** Header rewrites and event appends serialize on `<id>.jsonl.lock`; a lock timeout fails the write rather than proceeding unlocked.

## Dev Note

Persistence is deliberately outside `record`: the log does not know about files, and the writer only consumes events plus the `restore()` seam. This keeps the in-memory log testable and the file format replaceable.
