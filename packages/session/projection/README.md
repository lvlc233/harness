---
description: "Project turn summaries from session record events, with a legacy fallback for sessions without turn/step events."
kind: "package-reference"
---

# @new-harness/session-projection

English | [中文](README.zh.md)

## Summary

`@new-harness/session-projection` turns a record event log into per-turn summaries: start/end seq, input, step count, outcome, tool-call count, failed model attempts, input/output token totals when usage exists, and the last assistant reply. It consumes the durable `turn/*` and `step/*` events; old sessions with only messages fall back to grouping by `user/message`. Each summary also carries the turn's event slice for UI replay, with audit-only events (`request/snapshot`) filtered out — the record keeps them, the slice does not.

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

If any `turn/start` exists, the projection walks lifecycle events: `turn/start` opens a summary, `step/start` tracks the highest index, `step/end` adds tool calls, `assistant/attempt` counts failed model tries, `assistant/message` records the reply and adds its usage, and `turn/end` closes with outcome and steps. An unclosed turn is returned with `steps` set but no `outcome`/`endSeq`. Without any `turn/start`, it groups messages by `user/message` and attaches the following assistant text, leaving lifecycle fields absent. Both slice sites run the same `uiEvents()` filter, so the lifecycle and legacy paths expose the same event surface.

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

## Known Limitations and Deferred Work

- **Summary only.** No request headers, model route, usage, or per-step detail.
- **The event slice is filtered.** `request/snapshot` is dropped on purpose; a consumer that needs the loop's request snapshots must read the record directly (`replayRequests()` in `@new-harness/loop`).
- **Attempts are counted, not detailed.** `assistant/attempt` events bump the turn's `attempts` counter; the slice does not expose per-attempt codes or group retries.
- **Legacy sessions lose lifecycle fields.** Steps/outcome are unavailable.
- **Linear scan.** Every call re-reads every event.
- **No caching.** Hosts may memoize by last seq.

## Dev Note

This is the first consumer of the durable turn events: it proves the events are usable without the loop and gives the CLI a replay view that is not just the final message. It is also where the UI event surface is defined: audit-only events are filtered here, not suppressed in the loop or in the web host.
