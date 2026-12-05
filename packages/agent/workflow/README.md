---
description: "Workflow script orchestration: a pure vm engine plus the `workflow` tool that lets the model fan work out to subagents with agent()/parallel()/pipeline()/phase()/log() after ctx.approval review."
kind: "package-reference"
---

# @new-harness/workflow

English | [中文](README.zh.md)

## Summary

`@new-harness/workflow` runs a model-authored JavaScript body that orchestrates subagents and returns a JSON value. The script can call `agent(prompt, {label?, provider?})`, `parallel(thunks)`, `pipeline(items, ...stages)`, `phase(name)` and `log(message)`; it runs with top-level `await` and must end with `return <JSON-serializable value>`. The package has two layers: `runWorkflowScript()` is a pure engine over an injected `runAgent` hook (no subagent or model dependency), and `mountWorkflowTool()` exposes it as the `workflow { script }` tool through `@new-harness/tool-team`'s new `workflow` slot in the default composition. Before any execution the tool asks `ctx.approval` (or an injected `approve`) to review the **script source**; a rejection or a missing approval channel fails closed with `isError`, and no vm is created and no subagent starts. The vm context hides Node globals (no `require`/`process`/`fs`/network), enforces a script length cap and a timeout, but **vm is not a security boundary — approval is**; treat a script as arbitrary user code that a human (or policy) has allowed.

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

One row mounts the tool; it needs `ctx.approval` (or `options.approve`) at execution time, and `ctx.subagents` plus the calling agent to actually fan out. Mounting does not touch either service until the tool runs.

```text
import { mountWorkflowTool } from '@new-harness/workflow'

const dispose = mountWorkflowTool(ctx, { cwd, timeoutMs: 120_000, maxScriptLength: 20_000 })
```

The model calls `workflow` with one required string:

```json
{
  "script": "phase('review'); const reviews = await parallel([() => agent('Review src/a.ts'), () => agent('Review src/b.ts')]); return { reviews }"
}
```

The script body is plain JavaScript (not TypeScript), runs as an async function (top-level `await` is available), and its final `return` must be JSON-serializable; omitting `return` yields `null`. `agent()` opts: `label` (display name) and `provider` (model provider, forwarded as the subagent `route.provider`). `parallel(thunks)` runs every zero-argument function concurrently and returns results in input order. `pipeline(items, ...stages)` runs each item through the stages sequentially while different items run concurrently; a stage receives `(previousValue, originalItem, index)`. `phase()` / `log()` only record progress.

The tool result is JSON text. On success it contains `{ ok: true, result, agentsStarted, agents, phases, logs, durationMs }`. On failure it contains `{ ok: false, error, errorKind, agentsStarted, agents, phases, logs, durationMs }` and `isError: true`; `agents` always keeps the completed and failed subagent records, so work that already finished is visible even when the script throws or times out.

Programmatic consumers can skip the tool and call the engine directly:

```text
import { runWorkflowScript } from '@new-harness/workflow'

const outcome = await runWorkflowScript(script, {
  async runAgent(prompt, options, signal) { return await mySubagent(prompt, signal) },
}, { timeoutMs: 30_000, maxScriptLength: 20_000 })
```

## Understand the implementation

The engine creates one `vm` context containing only `agent`, `parallel`, `pipeline`, `phase` and `log`; `codeGeneration: { strings: false, wasm: false }` blocks dynamic `eval`/`Function`. The script is compiled as `(async () => { ...script })()` and executed with a synchronous vm `timeout` (so `while (true) {}` is interrupted). After the first `await` the vm timeout no longer applies, so a second timer bounds the whole run: on expiry the engine marks the run timed out and aborts an `AbortSignal` passed to every `runAgent` call, while the script promise itself cannot be force-killed (documented below). Results are normalized through `JSON.stringify`/`JSON.parse`, which both validates serializability and moves the value out of the vm realm so `deepEqual`/`instanceof` behave as expected in the host.

`agent()` validates its arguments, records the call before awaiting the hook, then resolves with the hook's text. If the hook rejects, the record keeps the error and the promise rejects with `agent "<label>" failed: <reason>`; the failure is never converted into a silent `null`. Script-level failures (throw, timeout, invalid return) become `ok: false` outcomes that keep every completed/failed agent record, phase and log. `parallel()` returns `Promise.all` (input order, first rejection propagates); `pipeline()` maps items to independent async chains so stages are ordered per item but items overlap. Concurrency is intentionally unbounded in v1; callers control fan-out by how they write the script.

The tool is the only place with real authority. It resolves `options.approval ?? ctx.approval` and `options.approbe ?? ctx.approval.decide` (an explicit `approve` callback is also supported for entrances/tests), sends `{ kind: 'command', command: script, cwd, tool: 'workflow' }`, and returns `isError` before creating the vm when the answer is false or when no provider is mounted. Approved scripts then start subagents with the calling agent as parent; each activation is disposed in `finally`, and aborting the signal interrupts activated subagents. The tool result never streams partial model text — only the final JSON envelope.

## Further Exploration

- [`@new-harness/tool-team`](../tool-team/README.md) — the `team` tool and the legacy step workflow, now named `workflow_steps`.
- [`@new-harness/subagent`](../subagent/README.md) — activation tree, depth and disposal.
- [`@new-harness/approval`](../../approval/approval/README.md) — the approval seam the script review goes through.

## Model Experience

### What the model sees

One tool schema (`workflow` with a `script` string) and one JSON result envelope containing the script value, agent records (prompt, label, text/error), phases, logs and duration. The model never sees intermediate subagent messages or partial streams; it writes the script, the engine collects results, and the tool returns once everything settles.

### Token effect

Only the final envelope enters the parent's context. Subagent turns are billed independently; the aggregate result is usually smaller than the individual child outputs because the script chooses what to return.

### KV Cache effect

None directly: the tool adds one schema and its result at the end of the turn; no workflow state is injected into the system prompt.

## Known Limitations and Deferred Work

- **The vm is not a security boundary.** It removes `require`/`process`/`fs`/network from the context and disables dynamic code generation, but escapes are not a guarantee; the real control is `ctx.approval` reviewing the script before execution. Do not expose `workflow` without an approval provider.
- **The script source is the approval unit.** The request uses `kind: 'command'` with the full script text, so providers can only permit/deny the whole script; there is no per-`agent()` or per-line review.
- **Timeout cannot force-kill a pending script promise.** The synchronous vm timeout handles loops, and the overall timer aborts subagents, but a script holding a custom pending promise that ignores the abort may continue running after the tool returns `isError`; v1 records that honestly rather than pretending it was killed.
- **Unbounded concurrency.** `parallel()` starts all thunks; a script with hundreds of items can start as many subagents as the runtime allows. `maxScriptLength`/`timeoutMs` are the only engine-side limits; there is no per-run agent cap or token budget.
- **No persistence, background runs, nested workflows or cancel/reconnect.** A run exists only for one tool call; the script cannot call `workflow()` recursively, and a restart loses it.
- **Legacy `workflow_steps` is a separate tool.** It is kept for compatibility but is unrelated to script orchestration; new work should use `workflow`.
- **Subagent failures reject inside the script.** A script that forgets to `try/catch` fails the whole run even though other completed results are retained in the envelope; that is deliberate (no silent swallowing).

## Dev Note

The package deliberately keeps the engine free of subagent/approval imports: `WorkflowHooks.runAgent` is the only bridge, so an entrance can reuse the engine with a different executor. Adding a real sandbox, per-agent caps or a persistent run store belongs here, not in the tool wrapper.
