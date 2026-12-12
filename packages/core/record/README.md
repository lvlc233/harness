---
description: "The `RecordStore` service behind `ctx.records`: live append-only record logs, validated lossless-JSON events, model-history derivation that folds replacement spans and keeps content blocks (text, assistant reasoning, image/file references), plus forks."
kind: "package-reference"
---

# @new-harness/record

English | [中文](README.zh.md)

## Summary

`@new-harness/record` provides `ctx.records` — a `RecordStore` service that owns live `Record`s. A record is an append-only log of validated, immutable events with dense `seq`; each event's payload is deep-copied and frozen, so nothing a caller does afterwards can rewrite committed history. The same log derives model-visible messages by folding replacement spans: a `compaction/prune` or `compaction/checkpoint` event replaces a `[startSeq, endSeq]` span with one message, which is the only way events leave derived history while staying in the log. A record also forks into an independent child that copies a prefix. A `user/message` event may also carry content blocks, which derivation keeps: a user turn that includes an image or a file hands that attachment to derived history instead of a flattened caption. Image blocks store an `ImageAttachmentRef` and file blocks a `FileAttachmentRef`, never base64 or file bytes: `appendUserMessage()` accepts only an already-stored reference (an inline image is rejected before anything is committed) and validates file references (there is no file byte form). The package stores nothing outside memory and knows nothing about agents, loops, or providers. Mounting the service registers `ctx.records` and creates no record.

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

const record = ctx.records.create({ kind: 'memory' }, brandString<RecordId>('r1'))
// create() with no id allocates record-<n>; durability is mandatory and has no default
```

### Append events

```text
import type { CallId } from '@new-harness/record'

const cid = (raw: string): CallId => brandString<CallId>(raw)

await record.append('user/message', { content: 'hello' })
await record.append('assistant/message', {
  content: '',
  toolCalls: [{ callId: cid('call-1'), name: 'read', arguments: '{"path":"a.txt"}' }],
})
await record.append('tool/result', { callId: cid('call-1'), content: 'ok', isError: false })

record.seq          // 3
record.eventAt(1)   // the assistant event, or undefined
record.events()     // readonly RecordEvent[], frozen, in seq order
```

`append()` returns `Promise<RecordEvent>` and **must be awaited**: there is exactly one commit point — the event enters the log and becomes visible to `events()` / `eventAt()` / `seq` only after the `Durability` port wrote it. When the write fails the log, `seq` and the file are all unchanged: the event never existed, and the next append reuses the same `seq`. Commits run on a serial chain inside the record, so concurrent calls queue in arrival order. `seq` is assigned densely from 0, plus one `time` epoch-millisecond timestamp. The payload must round-trip through JSON losslessly: `bigint`, functions, symbols, `undefined` values, non-finite numbers, cycles, sparse array holes, and non-plain objects (`Date`, `Map`, class instances) are rejected with `record event data is not lossless JSON at <path>: <reason>`, and a rejected payload commits nothing.

Besides the three message events, the loop writes durable lifecycle events: `turn/start { input, source? }`, `turn/end { steps, outcome }`, `step/start { index }`, `step/end { index, toolCalls }`, `tool/call { callId, name }`, `request/header { step, provider, model, tools?, estimatedInputTokens?, contextWindow?, estimate? }`, `assistant/attempt { step, attempt, provider, model, outcome, error?, errorDetail?, usage?, firstTokenMs?, durationMs? }`, and — when the caller attached a decision to the message — `mode/decided`. One `assistant/attempt` event is written per **real provider call** — successes included — and `provider` / `model` are the route that attempt actually hit, so after a fallback they differ from the step's `request/header`; `attempt` is the 1-based position in the whole call chain, `outcome` is `completed` / `failed` / `cancelled`, `usage` is what the provider reported, `error` is the flat `<CODE>: <message>` text for failed or cancelled attempts, and `errorDetail` is the provider's original text. `errorDetail` is log-only: it is not projected, not estimated, and a client reads `error` only, so a terminal `CONTEXT_WINDOW` failure keeps the stable `CODE: TEXT` in `error` and the raw provider text in `errorDetail`. `durationMs` is the integer number of milliseconds from the start of that attempt to its terminal event; `firstTokenMs` is the integer number of milliseconds from that start to the first non-terminal event and is omitted when the attempt produced no event at all. An attempt whose provider was never built writes no event. That attempt event is the only place token usage is recorded: `assistant/message` carries content, tool calls and blocks, never `usage`. `request/header.tools` lists the tool names that step advertised to the model, in schema order, and is omitted when the step sent no tools. The header also carries that step's input estimate: `estimatedInputTokens` is its total, `estimate` splits it into `text` / `files` / `tools` / `images` / `unknownImages` / `total` (the four counted parts sum to `total`, and `unknownImages` counts images no image estimate covered), and `contextWindow` is the window the estimate is measured against — written only when the model capability declares one. All three are optional and the record stores them as plain numbers: a header appended without them keeps its old shape, and none of them change what the model sees. Lifecycle events carry the step index only — there is no composition `phase` or `node` field; extra fields in an old log are not read. These events are logged but not projected into model history, so replay can reconstruct turn/step boundaries and each step's model route and tool surface without changing what the model sees.

`mode/decided` records why a turn runs the way it does: `{ mode?, active, switchedFrom?, provider?, model?, reason?, ms?, usage?, error? }`, written right after `turn/start` and before `user/message`. `mode` is the mode the judge picked and is omitted when judging failed; `active` is the mode the turn actually started in; `switchedFrom` is the mode it replaced and is present only when the switch really happened — "did it switch" is read from that field, not from comparing `mode` with `active`, because a switch to the judged mode leaves them equal while judging the current mode leaves them equal too. `provider` / `model` are where that judge call landed and are omitted when the judge failed before sending a request; `ms` and `usage` describe the judge call itself, not the turn's model calls. `error` means the turn did not start in the judged mode: either judging failed (`mode` omitted) or the switch failed (`mode` kept, `active` is the mode that stayed). The event only exists when the caller put a decision under `AgentInput.metadata` under the `MODE_DECISION_KEY` key; queued runs, steering injections and subagents carry none. Callers that read the log for UI replay get the same data the live stream carried.

The job registry writes two background-task lifecycle events: `job/start { id, kind, label, startedAt, tool? }` and `job/end { id, status, exitCode?, endedAt, detail? }`, where `status` is `completed`, `killed` or `failed`. A start without a matching end means the settlement was never recorded (the process exited before the job finished): readers must keep that interval as **incomplete history**, not infer completion or failure and never replay it. Per-chunk output never enters the record — the output ring lives only in the host process.

A failed checkpoint barrier **writes no event**: the commit point already sits on `append()`, so the failure is thrown on the spot and the stack is the context. The `checkpoint/failed` type is still exported (marked `@deprecated`) so old logs stay readable. `tool/call { callId, name }` is written right before a tool actually starts: the tools registry appends it once the call passed argument parsing, scope checks and guards, and the loop flushes it before `execute()` runs. It is not projected into model history; recovery reads it to tell the two dangling-call cases apart. A `tool/result` appended while repairing a dangling tool call is an ordinary result event with `isError: true`, so derived history, replay and the UI treat it as a normal tool result and never retry the call on their own: content starting with `TOOL_OUTCOME_UNKNOWN:` means the call had a `tool/call` (it may have run, so verify side effects before retrying), and content starting with `TOOL_NOT_STARTED:` means it never started (retrying is safe).

### Derive model history

```text
import type { Message } from '@new-harness/record'

const messages: readonly Message[] = record.deriveMessages()
// [{ role: 'user', content: 'hello' },
//  { role: 'assistant', content: '', toolCalls: [...] },
//  { role: 'tool', callId: 'call-1', content: 'ok' }]
```

Three event types derive a message; every other type stays in the log and out of history. A replacement event is the one other way the visible history changes: it hides a span and puts its own message at the span start.

| Event type | Derived message |
|---|---|
| `user/message` (with optional `blocks`) | `{ role: 'user', content }`, plus `blocks` when the event carries any |
| `assistant/message` (with optional `blocks`) | `{ role: 'assistant', content }`, plus `toolCalls` and `blocks` when the event carries them |
| `tool/result` (with optional `blocks`) | `{ role: 'tool', callId, content }`, plus `isError: true` and `blocks` when the event has them |

Derivation and replay share one fold: `deriveMessagesFromEvents(events)` returns the `Message[]`, and `deriveMessageEntries(events)` returns `{ message, seq }` pairs where `seq` is the position the message anchors to — the event's own seq for a message event, the span start for a replacement. `Record.deriveMessages()` delegates to the same function.

The fold takes a **seq-dense prefix starting at 0**: `events[i].seq === i` for every event, otherwise it throws `deriveMessageEntries needs events that form a dense prefix starting at seq 0; events[i] has seq n`. A slice that does not start at seq 0 is rejected instead of being renumbered, because a replacement's `endSeq` only means something in the original numbering.

A replacement is an ordinary event whose payload carries `replace: { startSeq, endSeq, message }`, and `replace` is only legal on the event types in `REPLACEMENT_EVENT_TYPES` (`compaction/prune` and `compaction/checkpoint`; the compaction package declares their payloads). The fold guarantees replacement spans are honest:

| Rule | Behavior |
|---|---|
| Output position | The replacement message appears at `startSeq`, and its entry's `seq` is `startSeq`; the event at that position derives no message of its own. |
| Hidden span | Events with `startSeq < seq <= endSeq` derive no message. |
| Absorption | When a later replacement's `[startSeq, endSeq]` contains an earlier replacement's span, the earlier one does not appear. The reverse direction (an earlier wide span containing a later narrow one) is not absorption. |
| Disjointness | Effective spans must not intersect; an intersection throws `replacement events at seq A and seq B have intersecting spans [a..b] and [c..d]`. |
| Span bounds | `startSeq <= endSeq` and `endSeq < the replacement event's own seq`. |
| Message shape | Checked against the `Message` union: a `tool` message needs `callId`, a `user` message must not carry `toolCalls`, an `assistant` message may carry `toolCalls`. |
| No pairing check | The fold never pairs tool calls with results; pairing is a writer invariant, and the fold only keeps spans honest. |

`append()` enforces the whitelist and the span/message shape before writing, so a replacement that fails them never enters the log. Intersecting effective spans are a fold error, not an append error: two honest replacements can still contradict each other, and the fold reports that instead of guessing which one wins.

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

An `assistant/message` may also carry reasoning blocks in `blocks`: `{ type: 'reasoning', text, signature? }` holds the reasoning text a model produced before its reply (Anthropic thinking / OpenAI-compatible `reasoning_content`). Reasoning blocks are valid only on `assistant/message`; `user/message` and `tool/result` reject them, `text` must be non-empty, and `signature`, when present, must be non-empty. Derivation keeps them in event order so assistant history can replay them.

### Declare an event type

A new event type is added by declaration merging against `@new-harness/record/types`, the exported subpath that owns `RecordEventMap`; `tests/record.spec.ts` does exactly this for `test/note`:

```text
declare module '@new-harness/record/types' {
  interface RecordEventMap {
    'test/note': { text: string }
  }
}
```

Once declared, the type works with `append()` and `events()`. It derives no message unless it is one of the three message events; a replacement-carrying type must also appear in `REPLACEMENT_EVENT_TYPES`. The compaction package declares `compaction/prune`, `compaction/checkpoint` and `compaction/failed` this way, and only the first two are on the whitelist.

### Replace a span of history

A replacement event is an ordinary log event whose payload carries `replace`. Appending one does not delete anything: the events inside the span stay in `events()` and in the persisted log, and only the derived history changes.

```text
record.append('compaction/checkpoint', {
  replace: { startSeq: 0, endSeq: 9, message: { role: 'user', content: '<checkpoint>' } },
  trigger: 'pressure', turn: 1, step: 3, provider: 'p', model: 'm',
  historyBeforeTokens: 4200, historyAfterTokens: 300,
})

deriveMessageEntries(record.events())[0]  // { message: <checkpoint>, seq: 0 }
record.eventAt(5)                         // the replaced event is still in the log
```

Derivation recomputes the visible history from the whole log on every call, so a fork, a restart, or a re-read derives the same view from the same events. A later replacement that covers the whole earlier span absorbs it; one that only partially intersects it makes the fold throw instead of silently choosing a prefix.

### Fork a record

```text
const child = record.fork({ kind: 'memory' })      // copy every committed event
const partial = record.fork({ kind: 'memory' }, 0)   // copy seq 0 only; the boundary is inclusive

child.id                        // a fresh record-<n>
child.meta                      // { forkedFrom: 'r1', inheritedEventCount: n }
child.append('user/message', { content: 'child-only' }) // parent.seq unchanged
```

The first argument of `fork(durability, boundary?)` is the new record's durability contract and is mandatory: the parent's commit port is bound to the parent's storage location and must not be inherited. `fork()` copies the prefix into a new independent record and records `forkedFrom` and `inheritedEventCount` in its frozen `meta`. The boundary defaults to the newest event and must be an integer inside the committed log; an empty record forks into an empty child when the boundary is `-1` or `0`. The child shares nothing with the parent: a fork copies the log array, so appending to either side never reaches the other.

### Find, list, and forget records

```text
ctx.records.get(record.id)    // Record | undefined
ctx.records.list()            // readonly Record[], frozen, in creation order
ctx.records.remove(record.id) // drops the registry entry and detaches it; reads still work
ctx.records.adopt(record)     // register an existing record (write-ownership handover)
ctx.records.forget(record)    // drop the registry entry WITHOUT detaching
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

Three files, three jobs: the store owns the registry, a record owns one append-only log, and `types.ts` owns the vocabulary. The split follows the two things that must stay uncoupled — what is committed (immutable, densely numbered) and what a model may see (derived by folding replacement spans). Deriving is a pure read over committed state: the package never builds a request and never contacts a provider.

### Commit path

```text
append(type, data): Promise<RecordEvent>      // queued on the record's serial chain
  -> snapshot(data): deep copy + freeze + reject anything JSON cannot round-trip
  -> assertMessageEventData(type, data): the three message events' current shape
  -> replacementOf(type, data, log.length): whitelist + span bounds + message shape
  -> event = Object.freeze({ seq: log.length, time: Date.now(), type, data })
  -> await durability.commit(event)            // the one and only commit point
  -> push event
  -> await store.publishAppend(record, event)  -> ctx.parallel('record/append', ...)
  -> return the frozen event
```

Every rejection happens before the commit, so a failed append leaves `seq` untouched and publishes nothing.

`Durability` must be given explicitly at construction and has no default: `{ kind: 'durable', commit }` or `{ kind: 'memory' }`. "Forgot to register the port" must not silently become "memory only". When the commit port fails even at rolling back it throws `RecordPoisonedError` and the record enters a poisoned terminal state that refuses further appends — the only stop condition, and it triggers only when the byte state is unknown.

Notification is not commit: `publishAppend` dispatches to listeners one by one (`ctx.emit` stops at the first throwing listener, so later ones never see the event); a failure only emits `record/append-listener-failed` and counts into `appendListenerFailures`, and never rejects `append` — the event is already in the file and in memory.

`settled()` drains the serial chain: side-channel writes (job lifecycle, agent-to-agent messages) may skip awaiting their own commit, but a reader that slices "what this turn added" by `record.seq` must await it first, otherwise an in-flight commit makes the cut point too small. `rebind(store, durability)` swaps ownership and the commit port (write-ownership handover) and runs on the chain: commits queued before it still go through the old port. The snapshot copies rather than trusting the caller's object: arrays and plain objects are rebuilt level by level and frozen, which is why a caller cannot rewrite history by mutating the object it passed.

### Derived history

```text
deriveMessages()
  -> deriveMessagesFromEvents(this.log)
       -> require events[i].seq === i (a dense prefix from 0), otherwise throw
       -> read every replace on REPLACEMENT_EVENT_TYPES:
            drop a replacement whose span a later replacement contains (absorption)
            throw when two effective spans intersect
       -> walk seq 0..n-1:
            a replacement's startSeq emits its message and skips to endSeq + 1
            otherwise the three message events emit their built-in message
       -> freeze entries / messages
```

The fold is the only derivation path: `Record.deriveMessages()`, `deriveMessagesFromEvents()` and `deriveMessageEntries()` all read the same function, so replay and a forward request can never diverge on which events are visible. The log always stays a complete record of what happened.

### Invariants

- `seq` is dense: events are numbered `0..n-1` with no gaps, and `record.seq === record.events().length`.
- Commit means written: an event is already durable before it enters the log, so there is no state in which an event is committed but not on disk; after dropping a trailing partial line the `seq` values are exactly `0..n-1` with no hole.
- Committed events are detached and frozen; mutating the caller's payload after `append()` cannot change what a reader sees.
- A rejected payload never commits and never publishes.
- Every returned collection is a fresh frozen array; an earlier `events()` or `deriveMessages()` snapshot does not change when the log grows.
- A fork copies the log array; it never shares it, so appending to a child cannot reach the parent.
- A visible replacement span is honest: `startSeq <= endSeq < the event's own seq`, message shape is a `Message`, and effective spans never intersect.

### Errors and messages

The package declares no error codes. Every rejection is a plain `Error` with a fixed message, and a caller that needs to branch matches the text.

| Situation | Message |
|---|---|
| payload is not lossless JSON | `record event data is not lossless JSON at <path>: <reason>` |
| `fork()` with a boundary outside the committed log | `fork boundary <boundary> is outside the committed log` |
| `create()` with an id already in the registry | `record "<id>" already exists` |
| `replace` on a type outside the whitelist | `record event type "<type>" must not carry replace; only compaction/prune, compaction/checkpoint may rewrite history` |
| replacement span out of contract | `record <type> replace.endSeq <n> must be less than the replacement event seq <seq>`, plus the `replace.startSeq`/`replace.endSeq` integer and ordering variants |
| fold input is not a dense prefix from 0 | `deriveMessageEntries needs events that form a dense prefix starting at seq 0; events[<i>] has seq <n>` |
| effective replacement spans intersect | `replacement events at seq A and seq B have intersecting spans [a..b] and [c..d]` |

The `<reason>` after the JSON path is one of `non-finite number`, `unsupported bigint`, `unsupported function`, `unsupported symbol`, `cycle`, `sparse array hole`, `non-plain object`, or `undefined value`. The path is a dotted path rooted at `data`, such as `data.toolCalls[0].arguments`.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `RecordStore` service: `create`, `get`, `list`, `remove`, `spawn` for forks, the optional `attachments()` accessor, `publishAppend`, the `ctx.records` augmentation, default export |
| [`src/record.ts`](src/record.ts) | `Record`: append validation (inline-image refusal, replacement whitelist/span/message shape), `appendUserMessage()` normalization, `deriveMessageEntries` / `deriveMessagesFromEvents`, `fork`, and the `record/append` event declaration |
| [`src/types.ts`](src/types.ts) | `RecordId`, `RecordSeq`, `CallId`, `AssistantToolCall`, `MessageImageBlock`, `MessageFileBlock`, `MessageBlock`, `UserMessageImageInput`, `UserMessageFileInput`, `UserMessageBlockInput`, `UserMessageInput`, `Message`, `RecordEventMap`, `RecordEventType`, `RecordEvent`, `ReplacementData`, `REPLACEMENT_EVENT_TYPES`, `RecordMeta` |
| [`tests/record.spec.ts`](tests/record.spec.ts) | The behavior contracts: commit, rejection, detachment, derivation (including attachment-backed user content blocks), the replacement fold (C1-C7, C4b, C5), dangling-tool-call repair, forks, registry, events, and the lifecycle header |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The package-level contract is enough for most consumers; read these when you need the mechanics underneath it.

- [`src/record.ts`](src/record.ts) — the lossless-JSON snapshot validator, the replacement fold, the three built-in message shapes, dangling-tool-call repair, and fork, in one file.
- [`src/types.ts`](src/types.ts) — the vocabulary, including the extensible `RecordEventMap` and the `REPLACEMENT_EVENT_TYPES` whitelist.
- [`tests/record.spec.ts`](tests/record.spec.ts) — the behavior contracts; its `test/note` augmentation is the worked example of adding an event type.
- [`../../agent/loop/src/index.ts`](../../agent/loop/src/index.ts) — the caller that maps derived messages onto `@new-harness/llm`'s message shape.

-----

<a id="model-experience"></a>
## Model Experience

This package sits directly upstream of a model request but never builds one. `deriveMessages()` is its only model-facing surface, and the caller decides whether to forward it.

### What the model sees

Potentially the derived array, and only through a caller. A derived `Message` carries `role` and `content`; a user message can also carry `blocks` (text plus stored image/file references), an assistant message can carry `toolCalls` (`callId`, `name`, `arguments`) and `blocks` (reasoning blocks plus image references), and a tool message carries `callId` plus an optional `isError`. The record adds no system prompt, no framing, no numbering, and no separator between messages: the derived array is exactly the folded events in `seq` order. An event with no built-in message shape is invisible to the model, and so is every event inside an effective replacement span.

### Token effect

None produced or measured. The record does not count, estimate, truncate, or summarize; every committed event stays in memory, and every visible event reaches the derived array however long it is. The text that reaches the model is exactly the text that was committed or written by a replacement message.

### KV Cache effect

Indirect. `deriveMessages()` recomputes from the log on every call and returns the same sequence for the same log, so a caller that appends only at the end hands the model a stable prefix. Appending a replacement that covers a prefix changes the visible prefix from the next call on. The package caches nothing and holds no prompt state.

<a id="known-limitations"></a>
## Known Limitations

These are current constraints of the contract, not a task backlog.

- **This package touches no files.** No persistence, no file, no replay after a restart: a record lives as long as the store and the process.
- **Validation is structural, not semantic.** Any plain object with the declared keys is accepted; a `tool/result` naming an unknown `callId` commits fine, and the fold never pairs calls with results. Pairing is a writer invariant.
- **No deletion.** Append-only: events stay in the log and in `events()`, and the log never shrinks. A replacement only hides its span from derived history.
- **A replacement span is checked when it folds.** `append()` rejects a bad span or message shape, but two honest replacements can still intersect; the fold then throws and names both event seqs instead of choosing a prefix.
- **The fold needs the whole prefix from seq 0.** `deriveMessagesFromEvents()` rejects a slice that does not start at seq 0, because a replacement's `endSeq` is only meaningful in the original numbering.
- **New event types must be declared through the `/types` subpath.** `RecordEventMap` is declared in `src/types.ts`, which is exported as `@new-harness/record/types`; a declaration merge against the package root does not reach it, because the root only re-exports the interface. A type that carries `replace` must also be listed in `REPLACEMENT_EVENT_TYPES`.
- **Errors carry no code.** Callers must match message text, which is stable but not machine-readable.
- **`time` is wall-clock.** Two events committed in the same millisecond share a timestamp; `seq` is the only ordering authority.
- **Image blocks are attachment references.** The event stores no image bytes; inline base64 is not accepted at all (store the bytes through `ctx.attachments.put()` first), and reading them back needs an attachment provider.
- **File blocks are references only.** There is no inline byte form for files and no normalizing upload path inside the record: `appendUserMessage()` validates the reference shape and rejects half-filled ones; storing the bytes stays the caller's job (`ctx.attachments.putFile()`). Derivation keeps the file block without touching storage.
- **Only reference blocks and assistant reasoning blocks are written.** `user/message`, `assistant/message`, and `tool/result` may all carry `blocks`, but an inline image on any of them is refused, and reasoning blocks are accepted on `assistant/message` only. The loop writes assistant blocks in the order reasoning, text, and image references, and passes through the image references a tool returned.
- **No size limit.** Nothing bounds the log length, the number of records, or the memory a store holds.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- `npm run check` — TypeScript plus the export JSDoc gate; `RecordStore`, `Record`, and every exported type carry JSDoc.
- `npm test` — node:test contracts under `packages/**/tests/*.spec.ts`; this package's contracts cover commit, rejection, detachment, derivation, the replacement fold (C1-C7, C4b, C5), dangling-tool-call repair, forks, registry, events, and the lifecycle header.
- `package.json` exports `.` → `src/index.ts` and `./types` → `src/types.ts`; the root re-exports all types and the `Record` class, while the subpath is the declaration-merging target for `RecordEventMap`. `cordis`, `@new-harness/brand`, and `@new-harness/attachment` are peer dependencies.
- The record is the repository's source of truth for model history: `@new-harness/llm` accepts an already-built `LlmMessage[]`, and the loop maps `deriveMessages()` output onto it. This package never imports the LLM package.

The interesting design pressure here is that "what happened" and "what the model sees" are different questions. Keeping them in one log with a derived surface is what makes forks and replacement spans possible without rewriting committed history.

</details>
