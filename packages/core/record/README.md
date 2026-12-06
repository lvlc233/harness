---
description: "The `RecordStore` service behind `ctx.records`: live append-only record logs, validated lossless-JSON events, per-type model-message projections that keep user content blocks, hidden replacement ranges, and forks."
kind: "package-reference"
---

# @new-harness/record

English | [中文](README.zh.md)

## Summary

`@new-harness/record` provides `ctx.records` — a `RecordStore` service that owns live `Record`s and one projection table shared by all of them. A record is an append-only log of validated, immutable events with dense `seq`; each event's payload is deep-copied and frozen, so nothing a caller does afterwards can rewrite committed history. The same log derives model-visible messages through per-type projections, hides replaced ranges from that derived surface without deleting them, and forks into an independent child that copies a prefix. A `user/message` event may also carry content blocks, which the projection keeps: a user turn that includes an image or a file hands that attachment to derived history instead of a flattened caption. Image blocks store an `ImageAttachmentRef` and file blocks a `FileAttachmentRef`, never base64 or file bytes: `appendUserMessage()` accepts only an already-stored reference (an inline image is rejected before anything is committed) and validates file references (there is no file byte form). The package stores nothing outside memory and knows nothing about agents, loops, or providers. Mounting the service registers `ctx.records` and creates no record.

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

### Mount the service

`RecordStore` extends Cordis `Service`, registers itself as `ctx.records`, and is the package default export. The `Record` class is exported too, but consumers obtain instances from `create()` or `fork()`.

```text
import { Context } from 'cordis'
import { brandString } from '@new-harness/brand'
import RecordStore from './src/index.ts'
import type { RecordId } from './src/index.ts'

const ctx = new Context()
await ctx.use(RecordStore) // provides ctx.records

const record = ctx.records.create(brandString<RecordId>('r1'))
// create() with no argument allocates record-<n>
```

### Append events

```text
import type { CallId } from '@new-harness/record'

const cid = (raw: string): CallId => brandString<CallId>(raw)

record.append('user/message', { content: 'hello' })
record.append('assistant/message', {
  content: '',
  toolCalls: [{ callId: cid('call-1'), name: 'read', arguments: '{"path":"a.txt"}' }],
})
record.append('tool/result', { callId: cid('call-1'), content: 'ok', isError: false })

record.seq          // 3
record.eventAt(1)   // the assistant event, or undefined
record.events()     // readonly RecordEvent[], frozen, in seq order
```

`append()` returns the committed `RecordEvent` and assigns `seq` densely from 0, plus one `time` epoch-millisecond timestamp. The payload must round-trip through JSON losslessly: `bigint`, functions, symbols, `undefined` values, non-finite numbers, cycles, sparse array holes, and non-plain objects (`Date`, `Map`, class instances) are rejected with `record event data is not lossless JSON at <path>: <reason>`, and a rejected payload commits nothing.

Besides the three message events, the loop writes durable lifecycle events: `turn/start { input, source? }`, `turn/end { steps, outcome }`, `step/start { index }`, `step/end { index, toolCalls }`, `request/header { step, provider, model, tools?, estimatedInputTokens?, contextWindow?, estimate? }`, and `assistant/attempt { step, attempt, provider, model, outcome, error?, usage?, firstTokenMs?, durationMs? }`. One `assistant/attempt` event is written per **real provider call** — successes included — and `provider` / `model` are the route that attempt actually hit, so after a fallback they differ from the step's `request/header`; `attempt` is the 1-based position in the whole call chain, `outcome` is `completed` / `failed` / `cancelled`, `usage` is what the provider reported, and `error` is the flat `<CODE>: <message>` text for failed or cancelled attempts. `durationMs` is the integer number of milliseconds from the start of that attempt to its terminal event; `firstTokenMs` is the integer number of milliseconds from that start to the first non-terminal event and is omitted when the attempt produced no event at all. An attempt whose provider was never built writes no event. That attempt event is the only place token usage is recorded: `assistant/message` carries content, tool calls and blocks, never `usage`. `request/header.tools` lists the tool names that step advertised to the model, in schema order, and is omitted when the step sent no tools. The header also carries that step's input estimate: `estimatedInputTokens` is its total, `estimate` splits it into `text` / `files` / `tools` / `images` / `unknownImages` / `total` (the four counted parts sum to `total`, and `unknownImages` counts images no image estimate covered), and `contextWindow` is the window the estimate is measured against — written only when the model capability declares one. All three are optional and the record stores them as plain numbers: a header appended without them keeps its old shape, and none of them change what the model sees. Lifecycle events carry the step index only — there is no composition `phase` or `node` field; extra fields in an old log are not read. These events are logged but not projected into model history, so replay can reconstruct turn/step boundaries and each step's model route and tool surface without changing what the model sees.

The job registry writes two background-task lifecycle events: `job/start { id, kind, label, startedAt, tool? }` and `job/end { id, status, exitCode?, endedAt, detail? }`, where `status` is `completed`, `killed` or `failed`. A start without a matching end means the settlement was never recorded (the process exited before the job finished): readers must keep that interval as **incomplete history**, not infer completion or failure and never replay it. Per-chunk output never enters the record — the output ring lives only in the host process.

A failed checkpoint writes `checkpoint/failed { barrier, error }` (`barrier` is `step` / `request` / `tool`); it exists for recovery context and assertions only and is not projected into model history. A `tool/result` appended while repairing a dangling tool call on recovery is an ordinary result event (`isError: true`, content starting with `TOOL_OUTCOME_UNKNOWN:`), so derived history, replay and the UI treat it as a normal tool result and never retry the call.

### Derive model history

```text
import type { Message } from '@new-harness/record'

const messages: readonly Message[] = record.deriveMessages()
// [{ role: 'user', content: 'hello' },
//  { role: 'assistant', content: '', toolCalls: [...] },
//  { role: 'tool', callId: 'call-1', content: 'ok' }]
```

Three event types have a built-in projection; every other type stays in the log and out of history until a projection is registered for it.

| Event type | Derived message |
|---|---|
| `user/message` (with optional `blocks`) | `{ role: 'user', content }`, plus `blocks` when the event carries any |
| `assistant/message` (with optional `blocks`) | `{ role: 'assistant', content }`, plus `toolCalls` and `blocks` when the event carries them |
| `tool/result` (with optional `blocks`) | `{ role: 'tool', callId, content }`, plus `isError: true` and `blocks` when the event has them |

A `user/message` event may carry `blocks` next to `content`: the event's `content` is the flattened text (what titles, search, and old readers use), and `blocks` keeps the ordered pieces so an image or a file survives derivation. Each block is `{ type: 'text', text }`, `{ type: 'image', attachment }`, or `{ type: 'file', attachment }`, where `attachment` is an `ImageAttachmentRef` / `FileAttachmentRef` from `@new-harness/attachment`; the event stores a reference, never base64 or file bytes. Images have no inline write path: store the bytes with `ctx.attachments.put()` first and pass the resulting reference to `appendUserMessage()`. Files likewise accept only a complete reference produced by `ctx.attachments.putFile()`, never a half-filled one:

A `user/message` event may also carry a `source` label recording where the prompt came from: direct user input usually omits it, queue execution uses `queue`, and an injection into the running turn uses `steer`. `source` is for history and audit only; derived messages and model requests ignore it, and older logs without the field keep their shape.

```text
const imageRef = await ctx.attachments.put({ mediaType: 'image/png', data: 'iVBORw0KGgo=' })
await record.appendUserMessage({
  content: 'What is in this picture?',
  blocks: [
    { type: 'text', text: 'What is in this picture?' },
    { type: 'image', attachment: imageRef },
    { type: 'file', attachment: notesRef }, // from ctx.attachments.putFile()
  ],
})
// committed event: [{ type: 'text', text: '...' }, { type: 'image', attachment: { id, mediaType, size, sha256 } },
//                   { type: 'file', attachment: { id, mediaType, size, sha256, name } }]
// deriveMessages(): [{ role: 'user', content: 'What is in this picture?', blocks: [...] }]
```

Passing an inline image to the synchronous `append()` throws and names `appendUserMessage()`; passing one to `appendUserMessage()` is rejected with `inline base64 is no longer accepted` (store it first). `tool/result` and `assistant/message` also accept reference-only `blocks` (for example an image a tool returned) and reject an inline image, a missing `content` or a missing `callId` the same way. Every message-event payload is validated against the current shape both on append and on `restore()`: a reference-only block needs no service at write time, so derived history can be written back unchanged, while a log that still holds an inline block is rejected instead of being derived.

### Override a projection

```text
const off = ctx.records.registerProjection('user/message', () => undefined)
record.deriveMessages() // the user event no longer reaches history
off()                   // restores the previous projection
```

`registerProjection()` stores the projection on the store, so the override applies to every record of that store, including events committed before the call. Returning `undefined` drops the event from history; returning a `Message` replaces the built-in shape. The returned disposer restores the previous projection only if the current registration is still the one it installed.

A new event type is added by declaration merging against `@new-harness/record/types`, the exported subpath that owns `RecordEventMap`; `tests/record.spec.ts` does exactly this for `test/note`:

```text
declare module '@new-harness/record/types' {
  interface RecordEventMap {
    'test/note': { text: string }
  }
}
```

Once declared, the type works with `append()`, `events()`, and `registerProjection()`; it still needs a projection to reach derived history.

### Hide a committed range from the derived surface

```text
record.append('assistant/message', { content: 'summary' }, {
  surface: 'replace',
  startSeq: 0,
  endSeq: 1,
})
// deriveMessages(): the summary, plus everything after seq 1
// events(): all four events, including the replaced pair
```

`surface: 'replace'` requires both bounds, requires integers, and requires `0 <= startSeq <= endSeq < record.seq` measured before this event is appended. It hides those seqs from `deriveMessages()` only; the events stay in the log, `eventAt()` still returns them, and `seq` still counts them.

### Fork a record

```text
const child = record.fork()      // copy every committed event
const partial = record.fork(0)   // copy seq 0 only; the boundary is inclusive

child.id                        // a fresh record-<n>
child.meta                      // { forkedFrom: 'r1', inheritedEventCount: n }
child.append('user/message', { content: 'child-only' }) // parent.seq unchanged
```

`fork()` copies the prefix into a new independent record and records `forkedFrom` and `inheritedEventCount` in its frozen `meta`. The boundary defaults to the newest event and must be an integer inside the committed log; an empty record forks into an empty child when the boundary is `-1` or `0`. A fork also inherits replacement ranges that were already active at the boundary; ranges created later in the parent stay parent-only.

### Find, list, and forget records

```text
ctx.records.get(record.id)    // Record | undefined
ctx.records.list()            // readonly Record[], frozen, in creation order
ctx.records.remove(record.id) // drops the registry entry and detaches it; reads still work
```

### Observe appends

```text
ctx.on('record/append', (subject, event) => {
  // subject: the Record, event: the committed event
})
```

The store publishes `record/append` after the event entered the log, once per append, on its own context; every listener sees every record, so filter on `subject`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the package realizes the behavior above; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

Three files, three jobs: the store owns the registry and the single projection table, a record owns one append-only log, and `types.ts` owns the vocabulary. The split follows the two things that must stay uncoupled — what is committed (immutable, densely numbered) and what a model may see (derived, overridable, hideable). Deriving is a pure read over committed state: the package never builds a request and never contacts a provider.

### Commit path

```text
append(type, data, options)
  -> if options.surface === 'replace': validate startSeq/endSeq against the committed log
  -> snapshot(data): deep copy + freeze + reject anything JSON cannot round-trip
  -> push Object.freeze({ seq: log.length, time: Date.now(), type, data })
  -> store.publishAppend(record, event)  ->  ctx.emit('record/append', record, event)
  -> return the frozen event
```

Every rejection happens before the push, so a failed append leaves `seq` untouched and publishes nothing. The snapshot copies rather than trusting the caller's object: arrays and plain objects are rebuilt level by level and frozen, which is why a caller cannot rewrite history by mutating the object it passed.

### Derived history

```text
deriveMessages()
  -> for each committed event in seq order:
       skip it if its seq falls inside a hidden replacement range
       projection = store.projectionFor(event.type) ?? builtinMessage
       push projection(event) when it returns a message
  -> return Object.freeze(messages)
```

Projections are resolved at derivation time and are not captured per event, so registering, replacing, or removing one changes how every existing event of that type derives. Hidden ranges live on the record, not in the log, so the log stays a complete record of what happened while the derived surface can be what a model should see.

### Invariants

- `seq` is dense: events are numbered `0..n-1` with no gaps, and `record.seq === record.events().length`.
- Committed events are detached and frozen; mutating the caller's payload after `append()` cannot change what a reader sees.
- A rejected payload never commits and never publishes.
- Every returned collection is a fresh frozen array; an earlier `events()` or `deriveMessages()` snapshot does not change when the log grows.
- Hidden ranges affect `deriveMessages()` only; nothing is removed from the log.
- A fork copies the log array; it never shares it, so appending to a child cannot reach the parent.
- The projection table is per store, shared by every record of that store.

### Errors and messages

The package declares no error codes. Every rejection is a plain `Error` with a fixed message, and a caller that needs to branch matches the text.

| Situation | Message |
|---|---|
| payload is not lossless JSON | `record event data is not lossless JSON at <path>: <reason>` |
| `surface: 'replace'` with only one bound | `replace needs both startSeq and endSeq` |
| `surface: 'replace'` with non-integer bounds | `replace bounds must be integers` |
| `surface: 'replace'` with a range outside the committed log | `replace range <startSeq>..<endSeq> is outside the committed log` |
| `fork()` with a boundary outside the committed log | `fork boundary <boundary> is outside the committed log` |
| `create()` with an id already in the registry | `record "<id>" already exists` |

The `<reason>` after the JSON path is one of `non-finite number`, `unsupported bigint`, `unsupported function`, `unsupported symbol`, `cycle`, `sparse array hole`, `non-plain object`, or `undefined value`. The path is a dotted path rooted at `data`, such as `data.toolCalls[0].arguments`.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `RecordStore` service: `create`, `get`, `list`, `remove`, the projection table, `spawn` for forks, the optional `attachments()` accessor, `publishAppend`, the `ctx.records` augmentation, default export |
| [`src/record.ts`](src/record.ts) | `Record`: append validation (inline-image refusal), `appendUserMessage()` normalization, derived history, `fork`, and the `record/append` event declaration |
| [`src/types.ts`](src/types.ts) | `RecordId`, `RecordSeq`, `CallId`, `AssistantToolCall`, `MessageImageBlock`, `MessageFileBlock`, `MessageBlock`, `UserMessageImageInput`, `UserMessageFileInput`, `UserMessageBlockInput`, `UserMessageInput`, `Message`, `RecordEventMap`, `RecordEventType`, `RecordEvent`, `MessageProjection`, `AppendOptions`, `RecordMeta` |
| [`tests/record.spec.ts`](tests/record.spec.ts) | The behavior contracts: commit, rejection, detachment, derivation (including attachment-backed user content blocks), overrides, replacement ranges, forks, registry, events, and the lifecycle header |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The package-level contract is enough for most consumers; read these when you need the mechanics underneath it.

- [`src/record.ts`](src/record.ts) — the lossless-JSON snapshot validator, the three built-in projections, and fork, in one file.
- [`src/types.ts`](src/types.ts) — the vocabulary, including the extensible `RecordEventMap` and the `AppendOptions` surface control.
- [`tests/record.spec.ts`](tests/record.spec.ts) — the behavior contracts; its `test/note` augmentation is the worked example of adding an event type.
- [`../../agent/loop/src/index.ts`](../../agent/loop/src/index.ts) — the caller that maps derived messages onto `@new-harness/llm`'s message shape.

-----

<a id="model-experience"></a>
## Model Experience

This package sits directly upstream of a model request but never builds one. `deriveMessages()` is its only model-facing surface, and the caller decides whether to forward it.

### What the model sees

Potentially the derived array, and only through a caller. A derived `Message` carries `role` and `content`; a user message can also carry `blocks` (text plus stored image references), an assistant message can carry `toolCalls` (`callId`, `name`, `arguments`), and a tool message carries `callId` plus an optional `isError`. The record adds no system prompt, no framing, no numbering, and no separator between messages: the derived array is exactly the projected events in `seq` order. Events hidden by `surface: 'replace'` are precisely the events a model cannot see.

### Token effect

None produced or measured. The record does not count, estimate, truncate, or summarize; every committed event stays in memory, and every non-hidden event reaches the derived array however long it is. The text that reaches the model is exactly the text that was committed.

### KV Cache effect

Indirect. `deriveMessages()` recomputes from the log on every call and returns the same sequence for the same log and projection table, so a caller that appends only at the end hands the model a stable prefix. Registering a projection or adding a replacement range changes the prefix from the next call on. The package caches nothing and holds no prompt state.

<a id="known-limitations"></a>
## Known Limitations

These are current constraints of the contract, not a task backlog.

- **In memory only.** No persistence, no file, no replay after a restart: a record lives as long as the store and the process.
- **Validation is structural, not semantic.** Any plain object with the declared keys is accepted; a `tool/result` naming an unknown `callId` commits fine, and calls are never paired with results.
- **No deletion or compaction.** Append-only: replaced events stay in the log and in `events()`, and the log never shrinks.
- **No per-record projections.** One table per store; a record cannot opt out of an override.
- **New event types must be declared through the `/types` subpath.** `RecordEventMap` is declared in `src/types.ts`, which is exported as `@new-harness/record/types`; a declaration merge against the package root does not reach it, because the root only re-exports the interface.
- **Errors carry no code.** Callers must match message text, which is stable but not machine-readable.
- **`time` is wall-clock.** Two events committed in the same millisecond share a timestamp; `seq` is the only ordering authority.
- **Image blocks are attachment references.** The event stores no image bytes; inline base64 is not accepted at all (store the bytes through `ctx.attachments.put()` first), and reading them back needs an attachment provider.
- **File blocks are references only.** There is no inline byte form for files and no normalizing upload path inside the record: `appendUserMessage()` validates the reference shape and rejects half-filled ones; storing the bytes stays the caller's job (`ctx.attachments.putFile()`). Derivation keeps the file block without touching storage.
- **Only reference blocks are written.** `user/message`, `assistant/message`, and `tool/result` may all carry `blocks`, but an inline image on any of them is refused; images must be stored through an attachment provider first. The loop itself writes text-only assistant replies (the stream has no image events) and passes through the image references a tool returned.
- **No size limit.** Nothing bounds the log length, the number of records, or the memory a store holds.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- `npm run check` — TypeScript plus the export JSDoc gate; `RecordStore`, `Record`, and every exported type carry JSDoc.
- `npm test` — node:test contracts under `packages/**/tests/*.spec.ts`; this package's contracts cover commit, rejection, detachment, derivation, overrides, replacement ranges, forks, registry, events, and the lifecycle header.
- `package.json` exports `.` → `src/index.ts` and `./types` → `src/types.ts`; the root re-exports all types and the `Record` class, while the subpath is the declaration-merging target for `RecordEventMap`. `cordis`, `@new-harness/brand`, and `@new-harness/attachment` are peer dependencies.
- The record is the repository's source of truth for model history: `@new-harness/llm` accepts an already-built `LlmMessage[]`, and the loop maps `deriveMessages()` output onto it. This package never imports the LLM package.

The interesting design pressure here is that "what happened" and "what the model sees" are different questions. Keeping them in one log with a derived surface is what makes forks, replacement ranges, and projection overrides possible without rewriting committed history.

</details>
