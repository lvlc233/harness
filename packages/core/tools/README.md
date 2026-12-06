---
description: "The `ctx.tools` registry and bounded-concurrency executor: `declare()`, `schemas()`, and `execute()`, where unknown tools, bad JSON, thrown errors, and `isError` results become per-call states instead of failed batches."
kind: "package-reference"
---

# @new-harness/tools

English | [中文](README.zh.md)

## Summary

`@new-harness/tools` provides `ctx.tools`, a `ToolRegistry` that declares tools and executes batches of model-issued calls. A declaration carries the name, the description, the JSON Schema parameters the model sees, and an `execute(input, context)` function. `execute(calls, options)` runs those calls with a bounded worker pool — ten at a time by default — and returns one result per call, in input order, each with `callId`, `name`, `content`, `isError`, and optional `blocks` (text or existing image references). A single call's failure never rejects the batch: an unknown tool, unparsable arguments, a thrown error, or a tool that returns `isError: true` all become that call's error result. Three things reject `execute()`: invalid options, an abort signal that stops further calls from being scheduled, and a throwing `onStart` callback. A scope can also `restrict({ allow, deny })` global tools for itself; `scopes` can be a chain and the nearest layer wins. Declarations can carry an optional `scope` key: `schemas(filter, scope)` and `execute(calls, { scope })` merge the global layer with that scope layer, with the scope winning on name collisions. A declaration can also be marked `deferred`, which keeps it out of `schemas()` until `activate(name)` releases it; activation is registry-wide and stack-shaped. The loop passes the agent id as the scope; the package still knows nothing about agents, records, or loops.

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

### Mount the service and declare tools

`ToolRegistry` extends Cordis `Service` and registers itself as `ctx.tools`; it is also the package default export. `declare()` stores a shallow-frozen copy of the declaration, rejects a duplicate name, and returns a disposer registered on the service fiber.

```text
import { Context } from 'cordis'
import ToolRegistry from './src/index.ts'

const ctx = new Context()
await ctx.use(ToolRegistry) // provides ctx.tools

ctx.tools.declare({
  name: 'read_file',
  description: 'read a text file',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  execute(input) {
    return { content: `read:${(input as { path: string }).path}` }
  },
})
```

`execute()` may return a result or a promise of one. Its second argument carries `signal`, an `AbortSignal` the tool may listen to; without a caller-provided signal each call receives a fresh signal that never aborts.

### Execute a batch of calls

`execute()` returns `{ results }`, one entry per call, aligned with the input:

```text
const execution = await ctx.tools.execute([
  { callId: 'c1', name: 'read_file', arguments: '{"path":"README.md"}' },
  { callId: 'c2', name: 'missing', arguments: '{}' },
])

execution.results // same order as the calls:
// [ { callId: 'c1', name: 'read_file', content: 'read:README.md', isError: false },
//   { callId: 'c2', name: 'missing', content: 'unknown tool "missing"', isError: true } ]
```

`arguments` is a JSON string, as the model produced it; an empty string is parsed as `{}`. Consider a third call whose tool throws: it becomes `{ content: 'tool "boom" failed: kaboom', isError: true }` and the other calls are unaffected.

### Defer a tool until it is activated

```text
ctx.tools.declare({
  name: 'search_docs',
  description: 'search the docs',
  parameters: { type: 'object' },
  execute() {
    return { content: '…' }
  },
}, { deferred: true })

ctx.tools.schemas()        // [] — deferred and not activated yet
ctx.tools.listDeferred()   // ['search_docs']

const release = ctx.tools.activate('search_docs')
ctx.tools.schemas()        // [{ name: 'search_docs', description: 'search the docs', parameters: … }]
release()                  // hidden again
```

`deferred` only affects `schemas()`; it never affects `execute()`, so a call that names a deferred tool runs exactly as before. Activation is registry-wide: one `activate()` makes the name visible to every scope's `schemas()`, and there is no per-session or per-agent activation. Each `activate()` pushes one layer, and the returned disposer only pops its own layer, so activating twice needs both disposers to hide the tool again; calling a disposer more than once is a no-op. The layer is an effect on the calling fiber, so releasing that fiber (a child context) pops its activation automatically without touching layers registered elsewhere. `listDeferred()` lists declared-but-unactivated deferred names in declaration order. `activate()` on a name that was never declared throws `unknown tool "<name>"`. `restrict()` still applies on top: an activated tool that a scope denies stays hidden in that scope.

### Cap concurrency and cancel

```text
const controller = new AbortController()
const pending = ctx.tools.execute(calls, {
  signal: controller.signal,
  maxParallelToolCalls: 4, // default 10
})

controller.abort() // pending rejects; calls already running decide for themselves
```

Abort stops the pool from starting further calls and rejects the pending `execute()`. A tool that is already running is not interrupted by the registry — it only sees the same `signal` on `context.signal`, so a tool that wants to stop must listen to it. `maxParallelToolCalls` must be a positive integer; anything else throws before a single call runs.
### Observe when a call starts

```text
await ctx.tools.execute(calls, {
  onStart: (call) => {
    // call: { callId, name, arguments } — the call is about to execute
  },
})
```

`onStart` runs after the arguments parsed, after scope resolution and after every guard passed, and immediately before `tool.execute()`; its return value is awaited. A call that names an unknown tool, whose arguments are not valid JSON, or that a guard blocks never triggers it, because such a call does not run. Throwing (or rejecting) from `onStart` fails the batch without executing that call; the loop uses this to flush the `tool/call` record event before tool bodies run.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the package realizes the behavior above; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

The registry owns declarations and scheduling; it does not own the work. A tool is a plain function plus metadata, so the registry can stay free of permissions, sandboxes, transports, and result formatting: it parses arguments, calls the function, and records text. That makes the executor small enough to reason about and keeps each tool's policy in the tool.

### Scheduling and ordering

`execute()` computes `workers = min(maxParallelToolCalls, calls.length)` and starts that many loops sharing one increasing index. Each worker takes the next index, runs that call, writes the result into `results[index]`, and takes another; the array is therefore positional, so completion order never leaks into the output. With `maxParallelToolCalls: 1` the batch is strictly serial; with an empty call list no worker starts and the result is `{ results: [] }`.

### Error taxonomy

```text
unknown tool "<name>"                          -> isError, the batch continues
invalid JSON arguments for tool "<name>": ...  -> isError, the batch continues
tool "<name>" failed: <message>                -> isError, the batch continues
tool returned { isError: true }                -> isError, the batch continues
signal aborted while scheduling                -> execute() rejects
onStart throws                                 -> execute() rejects, that call never runs
maxParallelToolCalls not a positive integer    -> throws before any call runs
```

Two things throw out of `execute()`: the abort check a worker performs before scheduling its next call (which throws `signal.reason` or `new Error('tool execution aborted')` when the signal has no reason), and a throwing `onStart`. A tool's own rejection, a JSON parse failure, and a missing name are all normal data.

### Cancellation

`signal` reaches two places: the scheduler's per-call check, and `context.signal` inside each tool. An abort therefore has two independent effects — the pool stops handing out new work, and tools that watch the signal can stop their own work and reject, which the registry then records as that call's `isError` result. If a tool ignores the signal, its result is computed but the batch has already rejected, so the caller never sees it.

### Declarations and schemas

`declare()` rejects a duplicate name with `tool "<name>" is already declared`, stores `Object.freeze({ ...definition })`, and registers the removal as an effect on `ctx.tools`'s context. The returned disposer only removes the entry it created, so a name that was disposed and re-declared is not deleted by the old disposer. `schemas()` returns a frozen array of frozen `{ name, description, parameters }` objects in declaration order; `parameters` is passed through untouched and is not schema-validated or parsed by this package.

### Deferred tools

`declare(..., { deferred: true })` records the name in a registry-level table keyed by name and ordered by first declaration, while the declaration itself stays in its normal scope layer. `schemas()` filters every merged entry through that table: a name with any deferred declaration is invisible until its activation depth is positive. `activate()` increments a per-name counter and returns an idempotent disposer that decrements it, which is why two activations need two disposers to hide the tool again. The counter is registry-level by design — the registry has no notion of a session — and it is dropped together with the deferred flag when the last declaration of that name is disposed. Execution never consults the table, so `execute()`, its error paths, and `restrict()` semantics are unchanged.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `ToolRegistry`: `declare()`, `schemas()`, the worker-pool `execute()`, error normalization, `ctx.tools` augmentation |
| [`src/types.ts`](src/types.ts) | `ToolDefinition`, `ToolResult`, `ToolResultBlock`, `ToolExecutionContext`, `ToolCallResult`, `DeclareOptions`, `ExecuteOptions`, `ToolExecution` |
| [`tests/tools.spec.ts`](tests/tools.spec.ts) | the behavior contracts: declaration, schema surface, ordering, error paths, concurrency cap, abort, scopes, guards, and deferred activation |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The package-level contract is enough for most consumers; read these when you need the surrounding mechanics or the design this package follows.

- [`src/index.ts`](src/index.ts) — declarations, the worker pool, and the error mapping.
- [`tests/tools.spec.ts`](tests/tools.spec.ts) — the behavior contracts, including every error string above.
- [`src/types.ts`](src/types.ts) — what a tool may return, and what an execution result carries back to the caller.

-----

<a id="model-experience"></a>
## Model Experience

This package shapes both halves of tool calling but never calls a model.

### What the model sees

`schemas()` is what a request advertises as tools: name, description, and parameters, in declaration order. After the model requests calls, `content` and `isError` are what gets written back as tool results — error text is model-visible on purpose, so the model can correct itself instead of the run failing. A tool may also return `blocks`: `{ type: 'text' }` blocks and/or `{ type: 'image', attachment }` blocks whose attachment already exists in `ctx.attachments`. The registry checks that shape before the blocks reach the record (a missing or malformed reference becomes that call's error result); it never stores or reads image bytes itself.

### Token effect

Nothing is counted, truncated, or formatted here. Every schema is part of the request on every call, and every result's `content` is as long as the tool made it; bounding either belongs to the caller or to a context section. Image blocks carry references, not bytes, so they add no prompt tokens of their own until the loop/adapters decide how to represent them.

### KV Cache effect

None of its own. Tool declarations are part of the request prefix, so a stable declaration order and stable schemas keep that prefix stable; adding or removing a tool changes the prefix.

<a id="known-limitations"></a>
## Known Limitations

These are current constraints of the contract, not a task backlog.

- **No argument validation.** Only `JSON.parse` runs; `parameters` is never checked against the parsed input. A tool that needs a schema check must do it inside `execute()` and return `isError`.
- **Results are text plus image references.** `ToolResult` holds `content`, `isError`, and an optional `blocks` array of text or image-reference blocks. There is no structured payload, inline image bytes, or streaming result; a tool that wants to return an image must store it through `ctx.attachments` first.
- **No per-tool timeout or retry.** A hanging tool holds its worker slot until it settles; the registry adds no deadline and no retry policy.
- **Abort does not cancel tools by itself.** The registry only passes the signal through and stops scheduling; a tool that ignores `context.signal` keeps running after the batch has rejected.
- **Scoped tools are explicit.** Declarations carry a `scope`; `@new-harness/plugin`'s `api.declareTool(agent, definition)` binds the calling agent automatically, while other callers must pass the scope key — the registry does not infer it from a Cordis child context.
- **One shared concurrency cap.** `maxParallelToolCalls` applies to the whole batch, not per tool, and there is no rate limiting or queueing across separate `execute()` calls.
- **Declarations are global, but visibility can be scope-filtered.** `restrict(scope, ...)` and `ScopedTools` hide tools per agent scope; there is no per-turn filtering.
- **Activation is registry-wide.** A deferred tool is hidden or visible for the whole registry: one `activate()` reaches every scope's `schemas()`, and there is no per-session, per-agent, or per-turn activation. Callers that need isolated activation distinguish tools by name in separate registries.
- **Deferred has no product-level declare/activate entrypoint.** Only the registry API exposes `deferred` and `activate()`; nothing in the harness declares a deferred tool or toggles activation for the model yet, so a caller that wants either does it by hand with `declare(..., { deferred: true })` and `activate()`.
- **Deferred is a property of the name, not the scope.** The deferred flag and the activation stack are keyed by name, so a name marked deferred in any layer is hidden everywhere until activated, and two declarations of the same name in different scopes share one activation count. A name that mixes a deferred declaration in one scope with an immediate one in another is therefore hidden as a whole until activated. Disposing the last declaration of a name drops its activation state.
- **No permissions or sandbox.** The registry executes whatever was declared; safety is the declaring plugin's responsibility.
- **No result truncation.** Long tool output is returned in full and will reach the model unless something upstream trims it.
- **Duplicate names are rejected, not replaced.** Re-declaring requires disposing the old declaration first.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- `npm run check` — TypeScript plus the export JSDoc gate.
- `npm test` — contract tests under `packages/**/tests/*.spec.ts`.
- The package has no demo script; `tests/tools.spec.ts` is the executable reference.

The executor must stay generic: if a change adds a transport, a permission model, or a schema validator, it belongs in a tool or a layer above, not in `ToolRegistry`. The contract tests are the reference for the behavior described above.

</details>
