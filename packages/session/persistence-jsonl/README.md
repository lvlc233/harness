---
description: "The `SessionPersistence` service behind `ctx.sessionPersistence`: the commit port that appends record events to JSONL, restores by session id, arbitrates write ownership of a session file through a lifecycle lease, and hands that ownership over."
kind: "package-reference"
---

# @new-harness/session-persistence-jsonl

English | [中文](README.zh.md)

## Summary

`@new-harness/session-persistence-jsonl` provides `ctx.sessionPersistence`. It is the commit port of a record: every event is written to `<home>/sessions/<sessionId>.jsonl` first and only enters the in-memory log once the write succeeded, so there is no state in which an event is committed but not on disk. It restores a record from that file with `ctx.records.restore()`, finds the latest session, and arbitrates write ownership of a session file — one file has exactly one writer at a time (a lifecycle lease); a second writer fails loudly and taking over an open session is an explicit handover. Session metadata (title, createdAt, provider/model/reasoningEffort, the Agent mode id `mode`, the user's pinned mode `pinnedMode`, the parent id `parent`, and the optional token budget `budget`) is stored in the header next to the format version, record id and record meta. Every following line is one event. Opening the file atomically removes a partial final line. `readSessionEvents(home, id)` reads events without opening a session; `forkSession(home, id, { atSeq? })` copies a prefix into a new session (model selection, mode and the token budget included), defaulting to the last `turn/end` boundary.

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

`open(id?, options?)` restores when the file exists, otherwise creates the file and record; `options.mustExist` makes a missing file an error (the resume path uses it so a typo cannot silently create an empty session). **`open()` is pure read**: it appends no events, and dangling tool calls are repaired at the start of a turn (the loop's `#turn`).

`append` must be awaited. When the write fails the file is truncated back to the committed length and the event never existed (memory does not advance, `seq` does not change); the caller gets a `SessionCommitError` naming `sessionId` and `seq`, and when even the rollback fails it gets a `RecordPoisonedError` and the record refuses further appends. `flush()` is only a barrier that drains the serial chain — the commit point already sits on `append()`, so there is no lagging failure to report. `latest()` returns the most recently modified session id and `list()` returns ids newest first.

**Write ownership.** `open()` takes a lifecycle lease on the session file (`<id>.jsonl.lease` holding the owner pid) and registers itself in a process-wide ownership table. A second instance in this process opening the same id throws `SessionWriteConflictError`; another process is refused while the holder is alive and may only take over once the holder has exited. Taking over an already open session is explicit: `open(id, { takeOver: previousHolder })` or `handOver(id, to)`. The handover runs on the serial chain; once drained, the record instance moves to the new holder together with its committed log and `seq`, and only its store and commit port are rebound — the new holder continues numbering from the current length, so two independently numbered logs can never exist. After `handOver` the old instance no longer writes that session: `updateMeta` / `setTitle` fail for it.

The package exports `listSessions(home)`, which reads each session file once without creating a context. Each row contains `{ id, updatedAt, title?, preview?, provider?, model?, reasoningEffort?, mode?, pinnedMode?, parent?, error? }`. `preview` is the first user message flattened to one line. `provider`, `model` and `reasoningEffort` describe the current model selection. `mode` identifies the current Agent mode and `pinnedMode` appears only when the user has pinned a mode. If the file cannot be read (e.g. corrupt JSONL or a format version mismatch), the row includes `error` and omits the preview and header-derived fields. `setTitle(id, title)` merges the title into the header. The CLI `sessions` command uses this list.

`forkSession(home, id, options)` copies an event prefix into a new session and returns its id. `options.atSeq` is an **inclusive** event seq and may point inside an open turn; a nonexistent event throws `RangeError`. Without `atSeq` it copies through the last `turn/end` (trailing events are not copied). The child header records the inheritance marker at write time as `meta: { forkedFrom: source recordId, inheritedEventCount: prefix length }`; no synthetic events are appended. `forkSession` neither opens nor activates the child, and never modifies the source file.

`deleteSessionFile(home, id)` takes the same writer lease and removes the file without loading its contents. This also works for a corrupt log. Release any open writer first. A conflict raises `SessionWriteConflictError` and a missing file returns `false`. `SessionTargetError.reason` distinguishes an invalid id (`invalid-id`) from a missing target on a required resume (`not-found`).

## Understand the implementation

The package no longer subscribes to `record/append`: what it hands to `records.restore()` is a commit port, and the record's `append()` only pushes an event into the in-memory log after the write succeeded. Committed writes and header rewrites share one serial chain per file, so writes never interleave. Opening an existing file parses the header and events, validates dense `seq`, `type` and the message-event payload shapes (via `ctx.records.restore()`), and restores the record with the original events and meta. A header whose `recordId` differs from the file name is rejected instead of being restored under the wrong id. A partial final line and a final line missing its newline are rewritten atomically once before restoring, so the next append starts on a complete line.

`open()` writes no events. Dangling tool calls are repaired by the loop at the start of a turn with `repairDanglingToolCalls` (from the record package): a requested tool call with no result and a `tool/call` gets a `TOOL_OUTCOME_UNKNOWN:` `tool/result` (`isError: true`, the call may have run), while one without a `tool/call` gets a `TOOL_NOT_STARTED:` result (`isError: true`, safe to retry). A normal session appends nothing.

This backend guarantees "committed work is not lost", not "external side effects happen exactly once"; an unfinished assistant stream may never have become an event, and an interrupted tool call recovers as the unknown result above — no replay, no automatic retry.

### Write ownership, atomic append and atomic writes

**A lease, not a lock per line.** A lock serializes bytes; a lease arbitrates numbering. Two writers alternating still collide on `seq`. So neither event appends nor header rewrites take a file lock any more — the lease is the only source of write ownership, and keeping a lock would only turn "the lease was bypassed" into silent serialization instead of a loud conflict.

Appends are atomic: after `open(file, 'a')` the write loops on `FileHandle.write` to cover short writes (a write may return after writing only part of the buffer without erroring), and on success `committedLength` advances. On failure the file is truncated back to the committed length, so the line is either fully visible or not there at all; when even that rollback fails the file state is unknown and the record enters the poisoned terminal state. A failure to open writes no bytes at all and needs no rollback.

Session-header updates (`updateMeta` / `setTitle`) are a read-merge-write of the whole JSONL that replaces the file with `writeFileAtomic()` (same-directory temp file + rename), so readers never see half a JSONL file. They run on the same serial chain as event appends, after the already committed writes, and `committedLength` follows the replacement. No write ownership means no right to rewrite the header: a session this instance does not hold is an error rather than a whole-file replacement of a file someone else is writing. New session files and forked session files are written atomically too. See [`@new-harness/atomic-write`](../../util/atomic-write/README.md) for the primitives.

Release order is: delete the on-disk lease first, and only on success drop the ownership entry and the record. When the lease cannot be deleted the ownership entry stays and `releaseFailures` counts it — better the next opener fails loudly than a session nobody holds gets adopted by a second writer.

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
- **A crash can leave a partial final line.** Reopening removes that line atomically or fails.
- **The header carries no history state.** A restored record sees exactly the events in the file; the header holds the format version, the record id, the fork meta and the session metadata.
- **One format version, no migration.** `SESSION_FORMAT_VERSION` is `3`, the version whose history is folded from replacement events (`compaction/prune`, `compaction/checkpoint`). A file with any other version is rejected with `session format version N; this build reads version 3 and does not migrate`, so upgrading to this build starts new sessions. There is no sidecar metadata path: titles and every other meta field live in the header.
- **One file has exactly one writer at a time.** A second writer fails loudly; taking over an open session is an explicit handover. When a lease cannot be deleted the session stays unopenable in this process (the ownership entry is kept) and `releaseFailures` records it.
- **A power loss can drop a contiguous tail.** Appends are not fsynced: a process crash loses no committed line, but a power loss can drop the last few committed events. An already corrupt file does not self-heal.

## Dev Note

Persistence is deliberately outside `record`: the log does not know about files, and the writer only consumes events plus the `restore()` seam. This keeps the in-memory log testable and the file format replaceable.
