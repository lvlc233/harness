---
description: "Project a turn → step → model/tool span tree from a session record's lifecycle events, tolerating unclosed spans and missing callIds but rejecting logs that predate those events."
kind: "package-reference"
---

# @new-harness/session-trace

English | [中文](README.zh.md)

## Summary

`@new-harness/session-trace` projects a saved session's record events into a span tree: one `TurnTrace` per turn, a `StepTrace` per step, and `model`/`tool` spans below. Every span carries start/end seq, start/end time, duration and status (`ok`, `error`, `cancelled`, `running`), so a crashed, cancelled or max-steps session still yields a usable tree. The projection reads only `turn/*` / `step/*` / `request/header` / `assistant/*` / `tool/result`; a log without `turn/start` or a step without `step/start` is rejected with a named error instead of being turned into a guessed timeline. It reads through `readSessionEvents()` and never mounts the record service.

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
import { buildTrace, readTrace, renderTrace } from '@new-harness/session-trace'

const turns = buildTrace(events)           // any RecordEvent[]
const saved = await readTrace(home, id)    // <home>/sessions/<id>.jsonl
console.log(renderTrace(saved))
```

CLI:

```sh
npm run chat -- trace                      # most recently updated session
npm run chat -- trace --session <id> --json
```

Shape:

```text
TurnTrace  { turn, kind:'turn', id, name, startSeq, endSeq?, startAt, endAt,
             durationMs, status, outcome?, attributes,
             steps: StepTrace[], toolCount, modelCalls }
StepTrace  { step, kind:'step', …span fields…,
             models: ModelSpan[], tools: ToolSpan[] }
ModelSpan  { kind:'model', …span fields… }
ToolSpan   { kind:'tool', …span fields…, callId? }
```

`attributes` keys by span kind:

| span | keys |
|---|---|
| turn | `input` (single line, truncated at 120 chars), `source` |
| step | `step` |
| model | `step`, `provider`, `model`, `attempt`, `toolCount`, `contentLength`, `inputTokens`, `outputTokens`, `error` |
| tool | `callId`, `arguments`, `isError`, `contentLength` |

## Understand the implementation

Lifecycle path: `turn/start` opens a turn, `step/start` opens a step, `request/header` opens a model span named `provider/model`, each `assistant/attempt` closes the open model span with `ok` / `error` / `cancelled` and records its real route, attempt number and token usage (`assistant/message` then only adds `contentLength` to the latest model span and opens one tool span per `toolCalls[]` entry), `tool/result` closes the tool span whose `callId` matches, `step/end` closes the step, and `turn/end` closes the turn plus anything still open under it. A retry or fallback hop that finds no open span opens its own model span at the attempt event, so every real provider call is one model span in order. Record has no `tool/call` event: the call is the `toolCalls` entry on the assistant message, and the result is what closes it. Every step and every model call must be announced: a `request/header` without an open `step/start`, an attempt or assistant event with no `request/header` in its step, a `tool/result` without `callId`, or a tree event outside a turn is an error naming the event seq — nothing is synthesized.

Unclosed spans: a new `turn/start`/`step/start` first closes whatever is still open at the previous event, and at the end of the log every open span is closed at the last event's time. Those spans keep `endSeq` absent and get `running`, so "opened but never closed" stays visible instead of being silently trimmed. A span closed by its parent's explicit `turn/end` inherits the turn's terminal status (`ok`/`error`/`cancelled`); spans closed at a boundary or at the log tail get `running`.

Ordering and time: when every event has a numeric `seq`, the input is sorted by `seq` first, so an out-of-order array still pairs calls with their results. `time` is used as-is; a missing `time` takes the previous event's time, or the next event's when it is leading, and 0 when nothing has a time. `durationMs` is `endAt - startAt` clamped to 0, so a clock that goes backwards yields 0 instead of a negative span.

The CLI text tree prints one line per span; it has no node/phase vocabulary because the projection has none.

## Further Exploration

- [`@new-harness/session-persistence-jsonl`](../persistence-jsonl/README.md) — `readSessionEvents`.
- [`@new-harness/loop`](../../agent/loop/README.md) — writes the lifecycle events and `toolCalls`.
- [`@new-harness/session-projection`](../projection/README.md) — flat per-turn summaries instead of the tree.
- [`@new-harness/cli`](../../../apps/cli/README.md) — the `trace` command.

## Model Experience

### What the model sees

Nothing; the trace is a host/read-side view.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations

- **Projection, not a tracer.** Spans are inferred from logged events; a model call without `request/header` is an error, and a tool call without a result keeps its span open.
- **Current log format only.** A log without `turn/start` (or a step that never wrote `step/start`) is rejected with an error naming the event; there is no synthetic timeline and no node/phase metadata.
- **No `tool/call` event.** A tool span starts when the assistant message requesting it is written, not when the tool actually begins executing.
- **Orphan results become their own span.** A `tool/result` whose `callId` matches no request is surfaced as a one-event tool span named `tool` instead of being dropped.
- **Model spans are attempts, not logical calls.** Each `assistant/attempt` closes (or, for a retried hop, opens) one model span, so a step with retries or fallback shows several model spans with their real routes; they are ordered, not grouped into a retry tree.
- **Linear scan, no caching.** Every call re-reads and re-projects the whole log.

## Dev Note

This is the read-side companion to `session-projection`: where that package answers "what happened per turn", this one answers "where did the time go". The tolerance rules were written from the loop's real event order (`step/start` → `request/header` → `assistant/attempt` → `assistant/message` → `tool/result` → `step/end`), so a cancelled or max-steps turn still produces a tree with visible open ends instead of a half-built one.
