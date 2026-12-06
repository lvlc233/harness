---
description: "Project turn summaries from a session record's lifecycle events; logs without turn/start are rejected instead of grouped by messages."
kind: "package-reference"
---

# @new-harness/session-projection

English | [中文](README.zh.md)

## Summary

`@new-harness/session-projection` turns a record event log into per-turn summaries: start/end seq, input, step count, outcome, tool-call count, real model attempts, input/output token totals when an attempt reported usage, and the last assistant reply. It consumes the durable `turn/*` and `step/*` events; a log without `turn/start` is rejected with a named error instead of being grouped by messages. Each summary also carries the turn's event slice for UI replay, with audit-only events (`request/snapshot`) filtered out — the record keeps them, the slice does not. The slice keeps `request/header`, tool results, attempts and usage facts, so a consumer can replay tool cards and errors without ever seeing the rebuild-only snapshot.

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
import { projectTurns } from '@new-harness/session-projection'

const turns = projectTurns(events)
// [{ turn: 1, startSeq: 0, endSeq: 8, input: 'do it', steps: 2,
//    outcome: 'completed', toolCalls: 1, reply: 'done',
//    events: [...turns minus request/snapshot...] }]
```

CLI:

```sh
npm run chat -- turns <id>
```

The `events` slice is the UI replay surface: it keeps the message events, headers, tool results, attempts and lifecycle markers, and drops `request/snapshot`. That event is the loop's audit/reconstruction material — rebuilding a model request from the log needs it, but a page replaying text, tool cards and errors does not, and copying it into every history response would re-send the model-visible inputs.

## Understand the implementation

The projection walks lifecycle events: `turn/start` opens a summary, `step/start` tracks the highest index, `step/end` adds tool calls, `assistant/attempt` counts one real model try and adds its usage, `assistant/message` records the reply, and `turn/end` closes with outcome and steps. An unclosed turn is returned with `steps` set but no `outcome`/`endSeq`. An empty log returns `[]`; a non-empty log without `turn/start` is an error. A lifecycle event with a missing or non-numeric field is an error naming its seq, so a corrupt log fails loudly instead of yielding `NaN`. Events before the first `turn/start` belong to no turn and are not part of any slice.

## Further Exploration

- [`@new-harness/session-persistence-jsonl`](../persistence-jsonl/README.md) — `readSessionEvents`.
- [`@new-harness/loop`](../../agent/loop/README.md) — writes the lifecycle events.
- [`@new-harness/cli`](../../../apps/cli/README.md) — the `turns` command.

## Model Experience

### What the model sees

Nothing; projection is a host/read-side view.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations

- **Turn summaries only.** No per-step detail: each step's route and tool surface live in the raw event slice, not in a per-step structure. Token totals appear only when an `assistant/attempt` reported usage.
- **The event slice is filtered.** `request/snapshot` is dropped on purpose; a consumer that needs the loop's request snapshots must read the record directly (`replayRequests()` in `@new-harness/loop`).
- **Attempts are counted, not detailed.** Every `assistant/attempt` (completed, failed or cancelled) bumps the turn's `attempts` counter; the slice does not expose per-attempt codes or group retries.
- **Events before the first `turn/start` have no summary.** They stay in the record but belong to no turn slice; the projection does not invent a turn for them.
- **Current format only.** A log without lifecycle events is rejected with an error.
- **Linear scan.** Every call re-reads every event.
- **No caching.** Hosts may memoize by last seq.

## Dev Note

This is the first consumer of the durable turn events: it proves the events are usable without the loop and gives the CLI a replay view that is not just the final message. It is also where the UI event surface is defined: audit-only events are filtered here, not suppressed in the loop or in the web host.
