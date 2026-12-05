---
description: "Rebuild every step's model request from a saved session's record events and verify that the log is replayable, naming the event seq and type behind each failed check."
kind: "package-reference"
---

# @new-harness/session-replay

English | [中文](README.zh.md)

## Summary

`@new-harness/session-replay` answers one question about a saved session: can its per-step model requests be rebuilt from the log, and if not, why not. It feeds the record events through `replayRequests()` (from `@new-harness/loop`), which reassembles each step from its `request/header` + `request/snapshot`, and layers five consistency checks on top: strict `seq` ordering, header/snapshot/step pairing, `toolCalls` ↔ `tool/result` pairing by `callId`, closed turns, and JSON-level readability. Every failing check's `detail` names the offending event `seq` and type, so `ok=false` alone is never the answer. This slice only rebuilds and verifies; it never re-sends a model request (`mode: 'verify'`). A session written before requests were logged degrades to a readable note instead of throwing.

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
import { buildReplay, verifySession, renderReplay } from '@new-harness/session-replay'

const report = buildReplay(events)                  // any RecordEvent[]
const saved = await verifySession(home, id)         // <home>/sessions/<id>.jsonl
if (!report.ok) console.error(report.errors.join('\n'))
console.log(renderReplay(saved))
```

CLI:

```sh
npm run chat -- replay                     # most recently updated session
npm run chat -- replay --session <id>
npm run chat -- replay <id> --json         # full report as JSON; exit 1 when any check fails
```

Shape:

```text
ReplayReport { sessionId?, mode: 'verify', ok, turns: TurnSummary[],
               requests: ReplayRequest[], notSent: NotSentStep[],
               checks: ReplayCheck[], errors: string[], degraded: string[] }
ReplayRequest { turn, step, model?, messageCount, toolCount, tools: string[], hasHeader }
NotSentStep   { turn, step, outcome: 'failed' | 'cancelled', error?, source: 'recorded' | 'legacy' }
ReplayCheck   { id, ok, detail }
```

`checks` always appears in this order:

| id | passes when | detail on failure names |
|---|---|---|
| `seq/monotonic` | every event has a numeric `seq`, strictly increasing, no duplicates | duplicate/backwards seq, the two event indexes and their types |
| `request/rebuild` | `replayRequests()` accepts the log, every `step/start` has a rebuilt request or is a failed step that never sent one (`notSent`), header and snapshot counts agree | the exception text from `replayRequests()`, or each step without a request (`turn N step M (seq S)`) |
| `tool/results` | every `assistant/message.toolCalls[]` has a `tool/result` with the same `callId` | each unmatched call: `call <id> (<name>) in turn N at seq S` |
| `turn/closed` | every `turn/start` has a `turn/end` | each open turn (`turn N (turn/start at seq S)`) and each orphan `turn/end` |
| `events/readable` | each event is an object with a type, a non-empty `data` payload, and JSON-serializes | event index, `seq`, type and the parser/serializer error |
| `expect/match` | every `expect` assertion holds | the mismatched turn count or the tools never requested |

`allowOpenTail: true` turns the last kind of failure into a passing check whose detail starts with `warning:`: a crashed turn leaves an open tail, and reading it should not require editing the log.

`expect` is optional and asserts against the log, not against a live model: `{ turns: 2, tools: ['read'] }` means exactly two projected turns and that `read` was requested by some `assistant/message.toolCalls`.

`degraded` records what this report could not cover; today that is only an empty log. A log without request evidence is not degraded — `request/rebuild` fails, because a log that cannot be rebuilt is not a verified one.

`notSent` lists steps that failed before a request existed: a step with `step/start`, no `request/header`/`request/snapshot`, and a `step/end` carrying `outcome: 'failed' | 'cancelled'`. They do not make `ok` false — the log is complete about what happened, nothing was sent — and `renderReplay()` prints them in a `not sent` block. A *completed* turn with a missing snapshot still fails `request/rebuild`, because that is lost evidence rather than an unsent step.

## Understand the implementation

One linear scan (`scanPositions()`) collects the fact table every check shares: per-event turn/step marks for `step/start` / `request/header` / `request/snapshot`, `turn/start` marks with the open one still unclosed, orphan `turn/end` seqs, requested tool calls, the set of `tool/result` callIds and explicit failed `step/end` outcomes. Turn numbering follows `turn/start`, or `user/message` when the log has no lifecycle events at all (that log still fails the closure check); events before the first turn marker are turn 0.

Request rebuilding is delegated: `replayRequests()` walks the same log, keeps the last `request/header` per step, resolves hash-only snapshots against the previous one, checks the snapshot hash and header/step pairing, and returns one request per snapshot. A throw from it (tampered hash, orphan snapshot, missing header) becomes the `request/rebuild` failure text, so the report still prints instead of the command crashing. `replayRequestsOf()` then zips those results with the snapshot marks to attribute each request to its turn, because `ReplayedRequest` carries the step number but not the turn.

The other checks are independent walks or derivations: `seq` order from the raw array, tool pairing from the scan's call marks against the result-callId set, turn closure from the open-turn marks, readability by re-serializing each raw event (`JSON.stringify` catches circular references; empty payloads are called out because a `data` with no fields cannot carry an event's meaning).

A `TOOL_OUTCOME_UNKNOWN:` result appended by recovery repair is an ordinary `tool/result`: it participates in tool pairing, and replay only rebuilds requests without executing tools, so it never replays a side effect or retries the call.

Only `checkExpect()` looks past the log's shape: it compares `expect.turns` with `projectTurns()`'s count and `expect.tools` with the names requested through `assistant/message.toolCalls` (a tool merely declared in `request/header.tools` does not satisfy it).

## Further Exploration

- [`@new-harness/loop`](../../agent/loop/README.md) — writes `request/header` / `request/snapshot` and owns `replayRequests()`.
- [`@new-harness/session-persistence-jsonl`](../persistence-jsonl/README.md) — `readSessionEvents`.
- [`@new-harness/session-projection`](../projection/README.md) — the per-turn summaries in `report.turns`.
- [`@new-harness/session-trace`](../trace/README.md) — the span tree over the same events.
- [`@new-harness/cli`](../../../apps/cli/README.md) — the `replay` command.

## Model Experience

### What the model sees

Nothing. Reports are a host/read-side view built from an existing log; no model call is made.

### Token effect

None. This slice never sends a request.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Verify only.** The report's `mode` is always `verify`; no request is re-sent and no reply is compared. Real replay is the next slice.
- **`hasHeader` is currently always true.** A step whose header is missing has no rebuildable request, so it never becomes a `ReplayRequest`; `request/rebuild` names it instead.
- **Tool pairing is strictly by `callId`.** A `tool/result` without a `callId` cannot prove which call it answers, so it does not satisfy the check (unlike `session-trace`, which falls back to request order).
- **Self-registered record projections are invisible.** `replayRequests()` derives history with record's builtin projection, so a session whose history came from a custom projection will not rebuild byte-for-byte.
- **Empty payloads are failures.** An event whose `data` has no fields is reported as unreadable rather than assumed meaningful.
- **No retry tree and no cross-turn context.** Each step's request is rebuilt on its own; repeated failed attempts are not grouped.

## Dev Note

This package is the read-side complement to the loop's write-side request logging: the loop writes `request/header` + `request/snapshot` precisely so that this package can prove a log is replayable. The check order mirrors the failure order a real replay falls over in — seq, then request pairing, then tool pairing, then turn closure — and each check explains itself by `seq`, because a verifier that only says `ok=false` cannot be acted on.
