---
description: "Replay recorded session cases against a minimal harness with a scripted provider and replayed tool results, assert turns/tools/final replies, and prove injected provider faults fail loudly."
kind: "package-reference"
---

# @new-harness/eval

English | [中文](README.zh.md)

## Summary

`@new-harness/eval` turns a recorded session into a reproducible test case and runs it. A case is a directory with a recorded `session.jsonl` (either plain `record` event lines or a persisted session file whose `{"format":"new-harness.session"}` header is skipped) and an optional `case.json` carrying `preset`, `expect` and `fault`. The runner first verifies the recording with `buildReplay()` (`@new-harness/session-replay`); a structurally broken log is reported as `structure: …` and nothing is executed. Otherwise it assembles a minimal harness — only `@new-harness/bundle-core`, so no file, shell, web or MCP tool is mounted — with a scripted `llmFactory`: call N replays the Nth recorded `assistant/message`, and every tool the fixture requested is declared with an executor that returns the recorded `tool/result`. When `preset` is set, that composition mode's skeleton drives the run, so the executed `step/start` events carry its `phase`/`node`. The recorded `turn/start` inputs are fed turn by turn, the new events are collected, and `expect` asserts the executed turn count, the ordered tool names, each turn's final assistant text, the per-turn step-level node sequence and the per-node token usage. `fault` injects `throw` or `abort` on model call N and must surface as `agent/error` with a failed/cancelled turn — a fault that never fires is a failure, never a silent pass. A case with neither `expect` nor `fault` only gets the structural check and never starts a harness, so it has no side effects at all.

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
import { loadCase, runCase, runFixtures, renderEvalReport } from '@new-harness/eval'

const result = await runCase('tests/fixtures/two-turns-with-tool')   // one case directory
const report = await runFixtures('tests/fixtures')                    // every case subdirectory
if (!report.ok) console.error(renderEvalReport(report))
```

CLI:

```sh
npm run chat -- eval run tests/fixtures
npm run chat -- eval run tests/fixtures --json   # { dir, ok, cases }; exit 1 on any failing case
```

Case layout:

```text
tests/fixtures/<case>/
  session.jsonl   # recorded record events; a session-file header line is skipped
  case.json       # optional
```

`case.json`:

```json
{
  "name": "mode-plan-execute",
  "preset": "plan-execute",
  "expect": {
    "turns": 1,
    "tools": ["read_note"],
    "replies": ["Done: read the note."],
    "steps": [
      [
        { "phase": "think", "node": "plan" },
        { "phase": "react", "node": "execute" },
        { "phase": "react", "node": "execute" },
        { "phase": "think", "node": "summarize" }
      ]
    ],
    "usage": [
      { "node": "plan", "inputTokens": 10, "outputTokens": 4 },
      { "node": "execute", "inputTokens": 50, "outputTokens": 11 },
      { "node": "summarize", "inputTokens": 40, "outputTokens": 7 }
    ]
  },
  "fault": { "call": 2, "kind": "throw" }
}
```

Every field is optional. `preset` is the composition mode the replay runs under (a built-in mode or `<home>/presets/<name>.md`); without it the harness default — one `react` node — applies. `expect.turns` is the number of executed turns; `expect.tools` compares the ordered tool names the replayed model requested (order, extra and missing names all fail); `expect.replies` compares each turn's last `assistant/message` content exactly, without trimming, and needs one entry per executed turn. `expect.steps` compares the executed `step/start` sequence **per turn**: entry i holds turn i's steps, the outer length must equal the executed turn count, and each turn's steps are compared position by position on the `phase`/`node` fields an entry declares (`{}` is rejected). Grouping is part of the contract — flattening would accept `[think, react]` + `[think, react]` where the run actually did `[think, think]` + `[react, react]`. `expect.usage` aggregates the `assistant/message.usage` of every step that ran a node across all turns and compares the declared token totals per `node` id; declared nodes must have run, and a node may appear once. `fault.call` is 1-based over model calls, matching the `assistant/message` order in the recording; `fault.kind` is `"throw"` (provider throws; the turn must end `failed`) or `"abort"` (the stream ends `aborted`; the turn must end `cancelled`). Unknown or misspelled `case.json` fields are rejected instead of ignored.

Shape:

```text
CaseResult { name, dir, ok, failures: string[], produced? }
CaseProduced { turns, replies: (string|undefined)[], tools: string[],
               steps: ProducedStep[][], outcomes: (string|undefined)[],
               errors: string[], toolResults, providerCalls }
ProducedStep { phase?, node?, inputTokens?, outputTokens? }
EvalReport { dir, ok, cases: CaseResult[] }
```

`steps` is grouped by turn: entry i holds the steps of the i-th executed turn (empty array when a turn wrote no `step/start`). Failure entries always name the assertion and the expected vs actual value, for example `expect.replies[turn 1]: expected "goodbye", got "hello"`, `expect.tools: expected [read_note], got []`, `expect.steps[turn 1]: expected [plan(think) → summarize(think)], got [plan(think) → execute(react) → summarize(think)]`, `expect.steps[turn 2][1].node: expected "summarize", got "execute"`, `expect.steps: expected 1 turn group(s), got 2`, `expect.usage[node "execute"].inputTokens: expected 999, got 50`, `fault: injected throw on model call 2 never surfaced as agent/error (silent success)`, or `structure: tool/results: 1 of 1 tool call(s) have no tool/result …`. A wrong node order prints that turn's two full sequences and then names each index that differs, so the diff does not have to be reconstructed by hand.

## Understand the implementation

Load: `loadCase()` reads `session.jsonl` (a missing or unreadable file is a `load:` failure, not a throw out of `runCase()`), skips a leading session-format header, and rejects lines that are not JSON objects with a numeric `seq` and a non-empty `type`. `case.json` is optional and strictly validated: `preset` must be a non-empty string, `expect.steps` entries need `phase` or `node`, `expect.usage` entries need `node` plus at least one token total, and duplicate usage nodes are rejected.

Verify: `buildReplay()` runs on the recorded events. Every failing check except one becomes a `structure: <check id>: <detail>` failure and the case stops there — no harness, no model call. A recording may carry `request/header` + `request/snapshot`; when it does, `request/rebuild` must pass. Hand-written fixtures usually carry neither, and for those the `request/rebuild` check is skipped — it is a session-replay contract, not a case-structure prerequisite; seq order, tool pairing, turn closure and readability still apply.

Plan: `planRecording()` extracts the user inputs (`turn/start.input`), one reply per model call (`assistant/message.content` + `toolCalls`, with `usage`), the ordered tool calls, and a `callId → tool/result` map.

Execute: the case gets a temporary `home` and `cwd` (both removed afterwards; `RunCaseOptions.home`/`.cwd` pin them for tests that assert side effects). A minimal `ResolvedProfile` loads only `@new-harness/bundle-core`, so the tool surface starts empty; `preset` is resolved by the core bundle exactly like an entry would (`getPreset(home, name)`, built-in modes included). The scripted provider counts calls in a closure outside the factory, because the registry builds a fresh provider for every call: call N either injects the declared fault or yields `text-delta` + `tool-call` + `done` for recorded reply N; running out of replies throws rather than inventing an answer. Each tool name in the fixture is declared on the agent's scoped tool view, and its executor does no work: it matches the recorded call by name and parsed arguments (stable-JSON comparison, falling back to the first unconsumed call of that name), returns the recorded `content`/`isError`, and returns an `isError` result when nothing was recorded.

Assert: `record/append` (filtered to this session's record) and `agent/error` are captured while the recorded inputs are sent one turn at a time. A rejected `whenIdle()` stops the run — later inputs are not fed, so post-fault inputs cannot be counted as successes. `summarizeProduced()` derives the executed turns, each turn's final assistant text, the ordered tool names, the `turn/end` outcomes, and the per-turn step groups: every `turn/start` opens a group, `step/start` appends an entry to the current group (with `phase`/`node` when the event declares them), and every `assistant/message.usage` in that step is added to it. Steps without a `node` (a legacy log replayed without a harness, i.e. the structure-only path) are kept but cannot satisfy a node assertion. `expect` is checked against those facts; without a declared `fault`, any `agent/error` fails the case. With a `fault`, all three pieces of evidence are required: the declared call happened, an `agent/error` was emitted, and the last turn ended in the kind's expected outcome. `runFixtures()` sorts case subdirectories by name (or runs the directory itself when it is a single case) and skips subdirectories that have neither case file.

## Further Exploration

- [`@new-harness/session-replay`](../../session/replay/README.md) — `buildReplay()`, the structural check this package composes.
- [`@new-harness/base`](../../bundle/base/README.md) — `createHarness()` and the `llmFactory` injection point.
- [`@new-harness/bundle-core`](../../bundle/core/README.md) — the only bundle an eval case mounts.
- [`@new-harness/loop`](../../agent/loop/README.md) — writes `assistant/attempt` and `turn/end` on provider failure; the fault assertions rely on that.
- [`@new-harness/cli`](../../../apps/cli/README.md) — the `eval run` command.

## Model Experience

### What the model sees

Nothing is called for real. The scripted provider receives the assembled `ChatRequest` (the loop does build it) but ignores it and replays the recording, so eval exercises the request assembly code path without a network round trip. Tool schemas that reach that request are the fixture's own declared tools — the core bundle mounts none.

### Token effect

None. No provider request leaves the process; recorded `usage` is replayed into the `done` event only so the produced log matches.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Assistant text and tool calls only.** Replayed replies carry text, tool calls and usage; images (`blocks`) and file attachments in a recording are not replayed.
- **Tool results are matched by name + arguments.** The executor gets parsed arguments, not the `callId`, so two recorded calls to the same tool with identical arguments are matched in order. Recorded results that were produced out of order for identical arguments cannot be distinguished.
- **The replay harness is not the production harness.** Only `bundle-core` is mounted, so system prompts, instructions, compaction and tools from other bundles are absent; cases validate loop/provider/tool-replay behavior, not the full bundle stack.
- **`expect` is equality, not a matcher.** There are no regex, substring or partial-object assertions; a case either matches the recorded fact exactly or fails. `expect.steps` is the exception in shape only: it is still exact equality, but each entry may declare just `phase`, just `node`, or both, and the turn grouping itself is asserted (the outer list needs one entry per executed turn).
- **Node assertions need node facts.** The `phase`/`node` sequence comes from the executed `step/start`; a case that only gets the structural check (no `expect`/`fault`) projects the recording instead, so an old recording without those fields has no node to assert.
- **Per-node usage, not per-step requests.** `expect.steps` covers the node walk per turn and `expect.usage` covers token totals per node across turns; per-step request payloads, timing and per-step tool sets are still not asserted.
- **Faults are declared per model call.** Only the Nth call is faulted; there is no rate, duration or random fault model.
- **A recording with fewer replies than calls fails.** That is deliberate (no invented answers), but it means a verbatim recording of a session that relied on retries needs the retry behavior modeled in the recording, not in the runner.

## Dev Note

The runner's value is that every step is a fact from the recording: the same log always produces the same inputs, replies and tool results, and nothing outside the fixture directory is read or written. That is also why the no-op executor and the empty core-only tool surface matter — a case that "passed" while really writing a file would be worse than no eval at all. Fault cases carry the same idea to its end: success means the injected failure was observed and classified, so a fault that silently did nothing is a test failure, not a pass.
