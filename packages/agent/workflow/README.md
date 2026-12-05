---
description: "Workflow script orchestration: a child-process runtime with restricted RPC for agent()/parallel()/pipeline()/phase()/log(), hard concurrency/total/item/time limits, and ctx.approval review of the script."
kind: "package-reference"
---

# @new-harness/workflow

English | [中文](README.zh.md)

## Summary

`@new-harness/workflow` runs a model-authored JavaScript body that orchestrates subagents and returns a JSON value. The script can call `agent(prompt, {label?, provider?})`, `parallel(thunks)`, `pipeline(items, ...stages)`, `phase(name)` and `log(message)`; it runs with top-level `await` and must end with `return <JSON-serializable value>`. The script runs **in a separate Node child process**, not in the host: the host only accepts five RPC operations and enforces concurrency, total-agent, item-count, sync-slice and overall time limits; timeouts/cancellation/crashes SIGKILL the child and abort already-started subagents. Before execution the tool asks `ctx.approval` (or an injected `approve`) to review the script source; rejection or a missing approval channel fails closed with `isError`, no child process starts and no subagent starts. The child is not an OS sandbox: it still runs as the same user with the same filesystem/network authority; the host-side limits and approval are the actual controls.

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

The script body is plain JavaScript (not TypeScript), runs as an async function inside the child (top-level `await` is available), and its final `return` must be JSON-serializable; omitting `return` yields `null`. `agent()` opts: `label` (display name) and `provider` (model provider, forwarded as the subagent `route.provider`). `parallel(thunks)` runs every zero-argument function concurrently, bounded by the concurrency cap, and returns results in input order. `pipeline(items, ...stages)` runs each item through the stages sequentially while different items run concurrently; a stage receives `(previousValue, originalItem, index)`. `phase()` / `log()` only record progress.

The tool result is JSON text. On success it contains `{ ok: true, result, agentsStarted, agents, phases, logs, durationMs }`. On failure it contains `{ ok: false, error, errorKind, agentsStarted, agents, phases, logs, durationMs }` and `isError: true`; `agents` always keeps the completed and failed subagent records, so work that already finished is visible even when the script throws, is killed or times out.

Programmatic consumers can skip the tool and call the engine directly:

```text
import { runWorkflowScript } from '@new-harness/workflow'

const outcome = await runWorkflowScript(script, {
  async runAgent(prompt, options, signal) { return await mySubagent(prompt, signal) },
}, {
  timeoutMs: 30_000,
  maxConcurrentAgents: 4,
  maxTotalAgents: 16,
  maxParallelItems: 32,
  syncSliceTimeoutMs: 5_000,
})
```

### Limits

| Option | Default | Meaning |
|---|---|---|
| `timeoutMs` | 120000 | Whole run, from fork to settlement |
| `syncSliceTimeoutMs` | 5000 | Script's initial synchronous slice inside the child |
| `maxConcurrentAgents` | 8 | Running `agent()` calls; excess waits in a queue |
| `maxTotalAgents` | 32 | Total `agent()` calls per run, queued included |
| `maxParallelItems` | 64 | Items per `parallel()` / `pipeline()` call |
| `maxScriptLength` | 20000 | Script source characters |

## Understand the implementation

### Child process and RPC

The host forks `child.ts` (TypeScript under the repo's tsx launcher), sends the script and a caps snapshot over Node IPC, and accepts only `agent`, `parallel` (item-count checked), `pipeline` (item-count checked), `phase` and `log` messages. The child evaluates the script inside a `vm` context containing exactly those five functions; `require`, `process`, `fs`, `fetch`, `eval`/`Function` are absent or blocked from the script context. The vm timeout only bounds the initial synchronous slice; the host's overall timer is the real deadline.

### Concurrency, totals and cancellation

The host keeps a semaphore for `maxConcurrentAgents`; requests above the concurrency cap wait in order and are never started concurrently. A separate counter rejects the `(maxTotalAgents + 1)`-th `agent()` request before starting it; the rejection is an ordinary `agent()` rejection the script can catch. `parallel()`/`pipeline()` item counts are checked on the host before any child runs. On overall timeout, external `AbortSignal`, or child exit/crash, the host sends SIGKILL, aborts every started subagent, drains the queue without starting it, and returns `ok: false` with `errorKind` `timeout`/`cancelled`/`crash`; phases, logs and completed agent records survive.

### Results and failures

Script failures (throw, syntax error, non-JSON return) become `ok: false` with `invalid-script`/`script`/`invalid-result`. An `agent()` failure rejects the promise; the record keeps the error and the script may `try/catch` it. A script-level failure never turns a failed agent into a silent `null`. The child exits after emitting the terminal message; promises the script leaves pending cannot keep the tool call alive.

### Tool layer and approval

The tool resolves `options.approval ?? ctx.approval` and `options.approve`, sends `{ kind: 'command', command: script, cwd, tool: 'workflow' }`, and returns `isError` before forking when the answer is false or no provider is mounted. Approved scripts start subagents with the calling agent as parent; each activation is disposed in `finally`, and the abort signal interrupts activated subagents. The tool result never streams partial model text — only the final JSON envelope.

## Further Exploration

- [`@new-harness/tool-team`](../tool-team/README.md) — the `team` tool and the separate step workflow.
- [`@new-harness/subagent`](../subagent/README.md) — activation tree, depth and disposal.
- [`@new-harness/approval`](../../approval/approval/README.md) — the approval seam the script review goes through.

## Model Experience

### What the model sees

One tool schema (`workflow` with a `script` string) and one JSON result envelope containing the script value, agent records (prompt, label, text/error), phases, logs and duration. The model never sees intermediate subagent messages or partial streams.

### Token effect

Only the final envelope enters the parent's context. Subagent turns are billed independently; the script chooses what to return.

### KV Cache effect

None directly: the tool adds one schema and its result at the end of the turn; no workflow state is injected into the system prompt.

## Known Limitations and Deferred Work

- **The child is not an OS sandbox.** It runs as the same user with inherited environment and normal filesystem/network authority; the vm/context restrictions only block script-language access. Do not treat it as a security boundary.
- **The script source is the approval unit.** The request uses `kind: 'command'` with the full script text; providers can only permit/deny the whole script, not individual `agent()` calls.
- **The tool has no user-cancel channel yet.** The engine accepts an `AbortSignal`, but the tool call chain does not expose cancellation; only the overall timeout currently cancels.
- **Limits are engine defaults, not profile config.** Concurrency/total/item/time caps are options to `runWorkflowScript`/`mountWorkflowTool`, not yet exposed through `bundle/tools` profile config.
- **No persistence, background runs, nested workflows or reconnect.** A run exists only for one tool call; a restart loses it.
- **No OS-level confinement or env scrubbing.** Secrets inherited by the child process are reachable if a script escapes the vm, which the vm does not guarantee against.

## Dev Note

The host owns orchestration and limits; the child owns only script evaluation and the five RPC calls. OS confinement belongs to a future sandbox integration, not this package.
