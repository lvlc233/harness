---
description: "Project a turn → step → model/tool span tree from session record events, tolerating unclosed spans, missing callIds and legacy logs without lifecycle events."
kind: "package-reference"
---

# @new-harness/session-trace

English | [中文](README.zh.md)

## Summary

`@new-harness/session-trace` projects a saved session's record events into a span tree: one `TurnTrace` per turn, a `StepTrace` per step, and `model`/`tool` spans below. Every span carries start/end seq, start/end time, duration and status (`ok`, `error`, `cancelled`, `running`), so a crashed, cancelled or max-steps session still yields a usable tree. Each step also carries the composition node it belongs to — `phase` (`think`/`react`/`gate`) and `node` (the skeleton node id) — taken from `step/start`; logs that never wrote those fields simply have no node information. It reads through `readSessionEvents()` and never mounts the record service; a log without lifecycle events degrades to a `user/message` grouping with one synthetic step per reply.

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
StepTrace  { step, phase?, node?, kind:'step', …span fields…,
             models: ModelSpan[], tools: ToolSpan[] }
ModelSpan  { kind:'model', …span fields… }
ToolSpan   { kind:'tool', …span fields…, callId? }
```

`attributes` keys by span kind:

| span | keys |
|---|---|
| turn | `input` (single line, truncated at 120 chars), `source` |
| step | `step`, `implicit` (filled in step, no `step/start`), `synthetic` (legacy step) |
| model | `step`, `provider`, `model`, `toolCount`, `contentLength`, `inputTokens`, `outputTokens`, `error` |
| tool | `callId`, `arguments`, `isError`, `contentLength` |

`phase` and `node` are typed step fields, not attributes: they are the step's identity within the active composition mode, so a consumer reads `step.node` instead of digging through a string map. Both are absent when the log has no such fact (legacy logs, implicit steps, synthetic legacy steps); they are never defaulted.

## Understand the implementation

Lifecycle path (any `turn/start` exists): `turn/start` opens a turn, `step/start` opens a step and records the `phase`/`node` it declares, `request/header` opens a model span named `provider/model`, `assistant/message` closes it with `ok` and opens one tool span per `toolCalls[]` entry, `assistant/attempt` closes the open model span with `error`/`cancelled`, `tool/result` closes the tool span whose `callId` matches (or, when the result has no `callId`, the earliest tool span still waiting), `step/end` closes the step, and `turn/end` closes the turn plus anything still open under it. Record has no `tool/call` event: the call is the `toolCalls` entry on the assistant message, and the result is what closes it.

Unclosed spans: a new `turn/start`/`step/start` first closes whatever is still open at the previous event, and at the end of the log every open span is closed at the last event's time. Those spans keep `endSeq` absent and get `running`, so "opened but never closed" stays visible instead of being silently trimmed. A span closed by its parent's explicit `turn/end` inherits the turn's terminal status (`ok`/`error`/`cancelled`); spans closed at a boundary or at the log tail get `running`.

Ordering and time: when every event has a numeric `seq`, the input is sorted by `seq` first, so an out-of-order array still pairs calls with their results. `time` is used as-is; a missing `time` takes the previous event's time, or the next event's when it is leading, and 0 when nothing has a time. `durationMs` is `endAt - startAt` clamped to 0, so a clock that goes backwards yields 0 instead of a negative span.

Legacy path (no `turn/start`): each `user/message` opens a turn; each `assistant/message` or `assistant/attempt` synthesizes one step that starts at the previous event and ends at the reply (`synthetic: true`). Tools hang off that reply and close on their results. Such turns have no `endSeq`; their status is inferred — `ok` when the last assistant reply requested no tools and nothing is left open, otherwise `running`; a failed or cancelled attempt makes the turn and step `error`/`cancelled`. A parent's `endAt` is widened to cover its children, so a tool result arriving after the synthetic step still fits inside the step's duration.

The CLI text tree prints `node=`/`phase=` on a step line only when the log recorded them, so an old session prints exactly the lines it printed before.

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

## Known Limitations and Deferred Work

- **Projection, not a tracer.** Spans are inferred from logged events; a model call without `request/header` is synthesized from its step boundary, and a tool call without a result keeps its span open.
- **Node facts come only from `step/start`.** A log written before composition modes existed (or a step the loop never announced) has no `phase`/`node`; the projection reports the absence instead of guessing a node. Step `phase` is the node kind, so a `plan-execute` plan step reads `phase: "think"` with `node: "plan"`.
- **No `tool/call` event.** A tool span starts when the assistant message requesting it is written, not when the tool actually begins executing.
- **Legacy timelines are approximate.** Synthetic steps start at the previous event, and their tool spans can end after the step's own end marker (the step's `endAt` is widened to cover them).
- **Orphan results become their own span.** A `tool/result` whose `callId` matches no request is surfaced as a one-event tool span named `tool` instead of being dropped.
- **No retry tree.** Multiple failed attempts before a successful model call are not grouped; each `assistant/attempt` closes the span that `request/header` opened.
- **Linear scan, no caching.** Every call re-reads and re-projects the whole log.

## Dev Note

This is the read-side companion to `session-projection`: where that package answers "what happened per turn", this one answers "where did the time go". The tolerance rules were written from the loop's real event order (`step/start` → `request/header` → `assistant/message` → `tool/result` → `step/end`), so a cancelled or max-steps turn still produces a tree with visible open ends instead of a half-built one.
