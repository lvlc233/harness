---
description: "The `ctx.agentLoop` driver factory: executes the bound Agent mode's organization (single / tool-loop / sequence) into a bound record — section assembly, one model call per step, tool execution, `isError` results for unanswered calls, one `assistant/attempt` line per real provider call (successes included) with its integer `firstTokenMs` / `durationMs` timings, and a per-step `request/snapshot` that makes the model-visible request rebuildable from the log."
kind: "package-reference"
---

# @new-harness/loop

English | [中文](README.zh.md)

## Summary

`@new-harness/loop` provides `ctx.agentLoop`, an `AgentLoop` service that registers a driver factory with `ctx.agents`. Every agent created with a loop binding runs turns: one user input becomes one record entry, then the mode's organization advances the turn — `single` makes exactly one model call with no tool surface, `tool-loop` assembles material, calls the model, and if the reply requests tools, writes the assistant's `toolCalls`, executes the tools, writes their results, and calls the model again, and `sequence` runs declared phases of those two in order. A `single` step that still requests tools fails closed; there is no built-in step cap, so a `tool-loop` advances until the model stops asking for tools or the turn is cancelled or fails. Model streams are consumed as events: `text-delta` and `tool-call` build the reply, `done` completes the step, and `error`/`aborted` terminate it — every real provider attempt (successful, failed or cancelled) writes one `assistant/attempt` line with its real route, outcome, usage and the integer `firstTokenMs` / `durationMs` timings the registry measured, and a failed logical call rethrows an `LlmError` that keeps `failure` with the stable code (for example `PROVIDER_ERROR: …` or `ABORTED: …`). Each step's request is built in one place (`src/request.ts`): history derived from the record, context assembly, `prepareCall()`, then the system message. From that one request the loop writes two same-source events: `request/header` with the route, the effective generation values and the tool names that step advertised, and `request/snapshot` with only the inputs the record cannot re-derive — the final system text, this step's injections, the compactor's output when compaction is configured, the full tool schemas and the assembled sections/variables — plus a canonical SHA-1 of that content. History messages are not stored: they are re-derived from the record at every step. `replayRequests()` reads a record's events back into one `{ step, hash, snapshot, request }` entry per step, rebuilding each request from the record-derived history plus the snapshot inputs and the header's route and generation values, so "what the model saw" is checkable against the log instead of being trusted. The `llm` layer stays pure: it receives a `ChatRequest` and knows nothing about sessions. Everything the agent knows lives in the bound record: history is re-derived from it at every step, so nothing is cached in the driver. The package is deliberately one path only — no recursion, no sub-agents, no retries, no compaction policy of its own — and a different organization is a different driver, not a change here. A binding may also carry a mutable `selection` (provider / model / session-level reasoning effort): the loop re-reads it before **every request**, so a switch applies from the next request while a request already streaming keeps the selection it started with.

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

### Mount in dependency order

`AgentLoop` extends Cordis `Service`, registers itself as `ctx.agentLoop`, and declares `static inject = ['agents', 'records', 'llm', 'context', 'tools']`, so Cordis guarantees those services exist before the loop is constructed. Mount order is still worth writing explicitly: agent → record → llm → context → tools → loop.

```text
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import RecordStore from '@new-harness/record'
import LlmRegistry from '@new-harness/llm'
import ContextRegistry from '@new-harness/context'
import ToolRegistry from '@new-harness/tools'
import AgentLoop from '@new-harness/loop'

const ctx = new Context()
await ctx.use(AgentRegistry)   // ctx.agents: registry and driver factories
await ctx.use(RecordStore)     // ctx.records: the logs a turn writes into
await ctx.use(LlmRegistry)     // ctx.llm: provider routing and calls
await ctx.use(ContextRegistry) // ctx.context: sections, variables, tool schemas
await ctx.use(ToolRegistry)    // ctx.tools: declarations and execution
await ctx.use(AgentLoop)       // ctx.agentLoop: registers the loop driver factory
```

Constructing `AgentLoop` registers the driver factory on `ctx.agents`; the registration is tied to the loop service's fiber, so unloading that fiber makes `create()` fall back to `AGENT_NO_DRIVER`. The factory is a normal `registerDriver` registration, which means the most recently registered factory wins.

### Bind a record, a model route and a mode

A loop agent's binding is its driver payload. `record` must already exist in `ctx.records`, `route` must name a registered provider, and `mode` is the Agent mode contract the turn executes.

```text
const record = ctx.records.create() // id is branded RecordId; a concrete id works too

const handle = await ctx.agents.create({
  driver: {
    record: record.id,
    route: { provider: 'my-provider', model: 'my-model' },
    mode: await loadMode(home, 'react'), // required: resolve it explicitly
    controls: { reasoningEffort: 'high', maxTokens: 8192, temperature: 0.2, stop: ['END'] }, // optional
    maxParallelToolCalls: 4, // optional; default is the tools service default (10)
    imageTokenBudget: 4096,  // optional; default DEFAULT_IMAGE_REQUEST_TOKENS_BUDGET (4096 tokens)
    imageBytesBudget: 8 * 1024 * 1024, // optional byte fallback; default DEFAULT_IMAGE_REQUEST_BYTES_BUDGET (8 MiB)
  },
})
```

`mode` is a required `@new-harness/mode` contract, not a preset or a skeleton: it declares capability types, one organization and default policies, and never names a provider, model or tool. The caller resolves it per home and passes it explicitly (the assembly layer `@new-harness/base`, subagent providers); a binding without `mode` fails that turn with `agent/error` — the loop does not pick a default mode. The loop validates the mode and runs `assertOrganizationCapabilities()` on every turn, so a `tool-loop` mode that does not declare the `tools` capability — or a `single` mode that marks `tools` as required — fails before any model call. Capabilities declared `required: true` are also checked against the mounted services (`model`, `tools`, `attachments`, `approval`, `sandbox`); a missing one fails the turn instead of running with a gap. `sequence` phases share the same record.

Register the provider before creating agents (`ctx.llm.register('my-provider', makeProvider)`), or mount a provider package. The binding is read and validated at the start of every turn, not at `create()` time, so a missing record or a malformed route fails that turn with `agent/error` while the driver keeps waiting for the next input. `controls` carries only the explicit generation values from the configuration surface; every step awaits `ctx.llm.prepareCall(route, controls)`, which layers the provider configuration defaults and the model's `maxOutputTokens` underneath. `stop` is the exception: it has no provider or model default layer, so it appears exactly when the caller put it in `controls` (the loop validates it as a non-empty array of non-empty strings). Values the caller did not set stay absent from `controls`.

`selection` is the same object the assembly layer holds and updates in place — `Harness.selectModel()` does exactly that: `{ provider, model, reasoningEffort? }`, not a copy of `route`. The loop re-reads it before building every step's request, so a switch applies from the next request; the step that is already streaming keeps the selection it started with. `selection.reasoningEffort` overrides `controls.reasoningEffort` only when the session explicitly selected one; omitted, the binding and provider defaults still apply. A malformed `selection` fails the next turn with `agent/error` instead of silently falling back to the fixed `route`.

`imageTokenBudget` caps the images one request may inline, counted in estimated visual tokens for images whose reference carries `width`/`height`. It defaults to `DEFAULT_IMAGE_REQUEST_TOKENS_BUDGET` (4096) and must be a positive integer. The per-image estimate is provider-aware: `estimateImageTokensFor(route.provider, ref)` applies the OpenAI-compatible low/high formula for `openai`/`deepseek`, `ceil(w × h / 750)` for `anthropic`, and the generic 512×512 tiles × 85 fallback otherwise; the numbers are local budgeting heuristics, not provider billing. Images without dimensions (older logs, or a header the attachment package could not parse) cannot be estimated and fall back to `imageBytesBudget`, which defaults to `DEFAULT_IMAGE_REQUEST_BYTES_BUDGET` (8 MiB of decoded bytes) and is also a positive integer. The two budgets are independent: a dimensioned image consumes only token budget, an unsized image consumes only byte budget. Images are resolved only after compaction and context assembly, so both budgets apply to the request that is actually sent and never to the record — see [Images and the per-request budget](#images-and-the-per-request-budget).

### Tool visibility

LoopBinding.toolFilter filters the schemas passed to the context assembler, so a caller can hide tools instead of only blocking calls. Schema resolution and execution both use `agent.scope`: the same `Scope` object the agent holds, with no separate key list. A tool declared in the agent's own scope or an ancestor scope is visible, a sibling agent's tool is not, and the global layer is always visible — the scope chain is the only authority.

Tools declared with `deferred: true` are absent from `ctx.tools.schemas()` until something calls `ctx.tools.activate(name)`, so an unactivated deferred tool is absent from the assembled request and from `request/header.tools`; activation is registry-wide, not per turn (see `@new-harness/tools`).

### Images and the per-request budget

Images live in records as attachment references, and the budgets apply when a request is assembled. `buildRequest()` handles only **user** message references: tool results and assistant replies may also carry image references, but those are never inlined — the adapter maps them to deterministic text placeholders (`[image <id>]`) and they do not consume the request budget.

For user images it walks one reference at a time in message order and stops at the first over-budget one; images after it are never read. A reference with `width`/`height` is measured with `estimateImageTokens()` (512×512 tiles × 85 tokens, exported by `@new-harness/attachment`); a reference without dimensions is measured by its decoded byte size and its bytes are read at that point. While both totals fit, every image is inlined as `{ mediaType, data }` exactly as stored. When a total is over budget, the longest prefix that fits is kept and the remaining images, counted from the last one backwards, become placeholder text:

```text
[image omitted: <name or id>, ~<tokens> tokens, budget <token budget> tokens]
[image omitted: <name or id>, <size> bytes, budget <byte budget>]   // image without dimensions
```

`name` is the attachment's display name when it has one and the reference id otherwise. The placeholder exists only in the outgoing request: records and `request/snapshot` still see only references (plus the `imageKept` count and the effective budgets), so `replayRequests()` needs the caller-supplied `images` bytes to rebuild the same inline/omitted split.

File blocks are handled separately and never touch the image budgets. Before the request leaves `buildRequest()`, every **user** `{ type: 'file', attachment }` block is rewritten to a text block `[file <name>]` (falling back to `[file <id>]`); the loop does not read the file bytes at all. Tool/assistant file blocks are left for the adapter, which applies the same placeholder, so a file costs exactly its short label and nothing else in the prompt.

### Session token budget

`LoopBinding.budget` is an optional, caller-owned state object: `{ limits?: { maxInputTokens?, maxOutputTokens?, maxTotalTokens }, used: { inputTokens, outputTokens } }`. The loop never creates or persists it; the assembler owns it, rebuilds `used` from the record on resume, and may change `limits` at runtime (a `setBudget()` between steps applies to the next check).

Enforcement happens at two points. At the start of every step (after `step/start`, before the request is built) the loop compares `used` with `limits`; if any limit is already exceeded the step fails with `budget exceeded: …` without building a request or calling a model. Every real provider attempt adds its `usage` as soon as it ends (successes, failures and cancellations alike, including every retry and fallback hop), and after the call the loop checks again; an over-budget call fails the turn — no `assistant/message`, no tool execution, no further step request — while its `assistant/attempt` line stays `completed` with its usage, because the call itself did happen.

Semantics: the budget is **session-cumulative** (all recorded `assistant/attempt` usage, including failed and cancelled attempts), and the comparison is strict — a total exactly equal to a limit is allowed, only `>` fails. Missing `usage` is never guessed: that attempt contributes nothing, so a provider that never reports usage cannot be budgeted. `maxInputTokens`/`maxOutputTokens` are optional per-side gates; `maxTotalTokens` is required. The error names every exceeded component, for example `budget exceeded: total 1200/1000` or `budget exceeded: input 800/700, total 1200/1000`. Resume re-checks the rebuilt usage before the first request, so a session that is already over budget refuses to run.

### Durable turn and step boundaries

Every turn writes lifecycle events into the bound record around the message events:

```text
turn/start { input, source? }
user/message
step/start { index } // index starts at 1
request/header { step, provider, model, reasoningEffort?, maxTokens?, temperature?, stop?, imageTokens?, imageTokenBudget?, imageBytesBudget?, tools?, estimatedInputTokens, contextWindow?, estimate }
request/snapshot { step, hash, snapshot? }
assistant/attempt { step, attempt, provider, model, outcome, error?, usage?, firstTokenMs?, durationMs? } // one per real provider call, successes included
assistant/message { content, toolCalls?, blocks? }
step/end { index, toolCalls, outcome?, error? } // outcome/error on request-build failure or a truncated tool call
turn/end { steps, outcome } // completed | failed | cancelled
```

A tool-using turn repeats `step/start` / `step/end` around each model request and tool batch. `request/header` is written after the context assembly, so its `tools` field is the exact list of tool names that step advertised, in schema order, including schemas contributed by context sources; when a step sends no tools the field is omitted. Each step re-runs `prepareCall()`, so the header also records the values `prepareCall()` prepared for `reasoningEffort` / `maxTokens` / `temperature` / `stop` — prepared values, not the wire body: an adapter may add a provider default (Anthropic sends `max_tokens: 4096` when `maxTokens` is absent) or drop a value its API rejects (Anthropic omits `temperature` when thinking is active); fields whose value is absent stay out, which keeps the default `{ step, provider, model }` shape. When the step inlined at least one estimated image, the header also carries `imageTokens`: the sum of `estimateImageTokensFor(route.provider, ref)` over the images that actually went into the request (omitted images do not count, and it stays absent when nothing is estimable). It is a budgeting estimate, not the provider's billed token count. Every step also records its own input estimate in the header: `estimatedInputTokens` is the total, `estimate` is the `@new-harness/llm-token-meter` breakdown (`text` + `files` + `tools` + `images`, with `unknownImages` counting images no image estimate covered), and `contextWindow` is the window `prepareCall()` resolved from the model capability — absent when the adapter declares none. `imageTokens` from the image budget is passed into that estimate as the request-wide image total (not a per-image average). The estimate only measures: no compaction, truncation, step budget or request body reads it, and `replayRequests()` does not use it. `prepareCall()` is async and awaited here because that is where the model capability (and therefore `contextWindow`) comes from. Resuming a session resolves the binding from the current configuration surface and writes a fresh header rather than reusing the old one (the header is a per-step snapshot; a re-resolved configuration replaces it). When the binding carries a `selection`, the header's `provider`/`model` are that step's effective selection. A model, tool, or cancellation failure still writes `turn/end` with `failed` or `cancelled`, so a replay can tell an unfinished turn from a completed one. When the model stream itself ends in `error` or `aborted`, the loop writes `assistant/attempt` once with `outcome: 'failed' | 'cancelled'` and an `error` string of the form `<CODE>: <message>`; a `usage` carried by that terminal event is stored on the same attempt, because a failed or cancelled call can still have consumed tokens; `firstTokenMs` and `durationMs` are copied from the registry report as-is, and an attempt that produced no event carries only `durationMs`; the throw that follows carries the same code in `LlmError.failure`, and the outer turn handler does not add a second attempt line. These events are logged but not projected into model history. When `buildRequest()` itself throws — context assembly, `prepareCall()`, or attachment resolution — no model attempt exists, so the step is closed with `step/end { index, toolCalls: 0, outcome: 'failed' | 'cancelled', error: '<CODE>: <message>' }`; a successful step keeps the old `{ index, toolCalls }` shape.

### Request-ready and overflow events

Two cordis events sit around the request path; neither is a record event.

`loop/before-step` fires after the step's budget gate and before `checkpoint('step')`, carrying `{ record, step, turn, route, controls?, signal }`. The loop awaits every listener before it builds the request, so a listener that writes replacement events into the record (the compaction service does) changes the derived history this step sends. A listener that changes history and a step that reads it cannot interleave.

`loop/context-overflow` fires when the stream ends with a `CONTEXT_WINDOW` terminal event and this step has not retried yet, carrying the same fields plus `failure: { code: 'CONTEXT_WINDOW', message }`. A listener returns `true` to mean it freed enough space; only then does the loop rebuild the request and send it once more. The retry reuses the step's injected strings (they were taken once) and the same `AbortController`; every real call still writes its own `assistant/attempt`, numbered consecutively across the retry, and `step/end` is written once for the final outcome.

The user-facing text for an unrecoverable overflow is one constant: `CONTEXT_WINDOW_FAILURE_TEXT`, defined by the loop. A failed overflow attempt writes `assistant/attempt.error = 'CONTEXT_WINDOW: <TEXT>'` and puts the provider's raw message in the log-only `errorDetail` field; once the retry is exhausted, `step/end.error` is the same `CONTEXT_WINDOW: <TEXT>` and the final `LlmError` message is `<TEXT>`, so `agent/error` and the SSE `agent/error` carry the stable text while the provider text stays in the log. The text is defined once, by the loop, whether or not a compaction listener is mounted.

### Request snapshots

`request/snapshot` is written next to `request/header` from the same request, and it records only what the record cannot re-derive: the final `system` text, this step's `injected` strings, the number of user images that survived the image budget (`imageKept`), the step's full `tools` schemas, and the assembled `context.sections` / `context.variables`. History messages are deliberately absent — the loop re-derives them from the record at every step, so storing them again would copy the whole conversation into every step of the log. Route and `prepareCall()` results stay in `request/header`; one header plus one snapshot is exactly one `ChatRequest`. When the step saw user image references, the header also records the prepared `imageTokenBudget` / `imageBytesBudget`, because the placeholder text names those numbers.

`hash` is the SHA-1 of the snapshot serialized canonically (sorted keys), and it is written on every step. When it equals the previous `request/snapshot`'s hash, `snapshot` is omitted and the old content stays authoritative — because the hash covers only non-derivable inputs, the growing history does not change it, so a straightforward tool turn stores the snapshot once and then writes one hash per step. A system change, a new injection, or a tool-surface change makes the hash differ and a fresh full snapshot is written. Dedup reads the last hash from the record itself, not from driver memory.

`replayRequests(record.events())` rebuilds every step: history is folded from the events before that step with the same `deriveMessagesFromEvents()` the driver uses, so replacement events written by compaction are part of the rebuild; injections are inserted before the last user message the way `ctx.context.assemble()` inserts them, user file blocks collapse to their deterministic labels, and the snapshot's `system` and `tools` plus the header's route and generation values complete the request. It returns `{ step, hash, snapshot, request }` per step and verifies every hash on the way, so a mutated log or a serialization mismatch fails loudly instead of yielding a plausible-looking request. The entry also checks for the removed nested `snapshot.compacted` field and throws instead of replaying the old snapshot shape. `replayRequests(record.events(), { images })` additionally re-applies the recorded `imageKept` plan with the header budgets: kept user images are inlined from the supplied `refId → bytes` map and the rest get the same `[image omitted: …]` text, so the rebuilt request deep-equals the one the scripted provider received (the contract tests assert this for text, tool, file, and image steps). Without `images` the rebuilt request keeps attachment references and stays pure/sync.

`@new-harness/session-projection` filters `request/snapshot` out of `TurnSummary.events` for exactly that reason: it is audit/reconstruction material, and the UI event slice would otherwise carry the model-visible inputs it does not need. The record keeps it.

### Provide context and tools

A turn's request is assembled from `ctx.context` and the tools the context layer contributes. Declaring a section and declaring a tool are both enough to change what the model sees:

```text
ctx.context.registerSection({ name: 'persona', text: 'You are a careful coding agent.' })
ctx.context.registerVariable('workspace', '/repo')

ctx.tools.declare({
  name: 'read_file',
  description: 'read a text file',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  execute(input) {
    return { content: `read:${(input as { path: string }).path}` }
  },
})
```

The loop passes `ctx.tools.schemas()` into `assembly.tools` as direct tool declarations, and declares nothing itself. Context tool schema sources therefore merge with `ctx.tools` — and a duplicate name between them fails assembly for that turn.

### Send input, cancel, dispose

```text
handle.send({ content: 'read README.md and summarize it' })
await handle.whenIdle() // resolves when the turn settled; rejects with the turn's error

handle.cancel({ kind: 'user' }) // aborts the model call or tool batch in flight
await handle.dispose()         // aborts too, and the driver loop exits
```

Inputs are consumed one at a time, in the order the handle queued them, so turn two's request already contains turn one's history. `cancel()` only aborts work in flight — the model call, or a tool batch sharing the same signal; the agent's own phase handling turns that abort into an `agent/error` and a return to `idle`, and the next input starts a fresh turn.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the package realizes the behavior above; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

The loop is a driver, not a scheduler. It is started by the agent runtime and talks to the rest of the app only through `ctx` services: `ctx.records` for state, `ctx.llm` for the model call, `ctx.context` for request material, `ctx.tools` for execution. That keeps the agent contract untouched — swapping this file for a graph driver or a batch driver is a different `registerDriver` call, and nothing in agent, record, llm, context, or tools changes.

### Turn and step loop

A turn starts by reading the binding and the mode. `binding.mode.organization` then decides the step sequence: `single` runs exactly one step with no declared tool surface; `tool-loop` repeats steps until the model stops requesting tools; and `sequence` runs each declared phase in order, sharing the same record. Every step follows the same path:

```text
user input ──> record: user/message
                   │
            each step (organization decides how many):
                   ├─ host.takeInjected()     ──> string[]
                   ├─ ctx.parallel('loop/before-step', { record, step, turn, route, controls?, signal })
                   │    (await every listener; a compaction listener writes replacement events here)
                   ├─ buildRequest({ ctx, agentId, record, binding, injected, scope, signal, allowTools })
                   │    ├─ record.deriveMessages() ──> LlmMessage[] (folds replacement spans)
                   │    ├─ ctx.tools.schemas(binding.toolFilter, scope) ──> ToolSchema[]
                   │    ├─ ctx.context.assemble({ agentId, recordId, messages, injected, tools })
                   │    ├─ await ctx.llm.prepareCall(route, controls, signal) ──> effective step controls
                   │    │    (the step's AbortController is created first; cancelling the turn
                   │    │     also cancels the adapter's model-capability lookup)
                   │    ├─ assembly.system + binding.systemPrompt ──> leading system message (only when non-empty)
                   │    └─ ──> ChatRequest { route, messages, tools?, effective controls }
                   ├─ requestHeader(request) ──> record: request/header { step, provider, model, reasoningEffort?, maxTokens?, temperature?, stop?, imageTokens?, tools?, estimatedInputTokens, contextWindow?, estimate }
                   ├─ requestSnapshotEvent(record, built) ──> record: request/snapshot { step, hash, snapshot? }
                   │    (snapshot = system, injected, imageKept?, tools, context; unchanged non-derivable input ⇒ hash only)
                   ├─ ctx.llm.streamResolved(request, { signal, onAttempt }) ──> events
                   │    (a CONTEXT_WINDOW terminal event ⇒ ctx.serial('loop/context-overflow');
                   │     a listener returning true ⇒ rebuild + one retry, otherwise stable-text failure)
                   ├─ no tool calls: record: assistant/message; turn ends
                   └─ tool calls:    record: assistant/message with toolCalls
                                     ctx.tools.execute(calls, { scope: agent.scope }) ──> record: tool/call per call, then tool/result per call
                                     next step
```

The driver holds no conversation state: `record.deriveMessages()` is the only source of history, which is why a tool result written in step *n* is visible to the request in step *n+1* with no copying. `buildRequest()` uses `assembly.messages` as-is after prepending the system message; the loop adds no messages of its own, and the step loop never assembles system, messages, header or snapshot itself. The snapshot only records the non-derivable inputs, so `replayRequests()` can rebuild each request by re-deriving history from the events before that step.

Image blocks are the one post-assembly step: a record image block carries an `ImageAttachmentRef`, and `buildRequest()` resolves every **user** reference through `ctx.attachments.read()` into inline `{ mediaType, data }` blocks just before the request is handed to the adapter. Tool results and assistant replies keep their references: adapters map those to deterministic `[image <id>]` text placeholders, so no base64 ever reaches a role whose wire shape is text-only. Resolution happens after assembly, so neither the events nor the snapshot ever contain image bytes; a step whose messages hold no reference never touches `ctx.attachments`, and a reference with no mounted attachment service fails the step with an error naming `ctx.attachments` instead of silently dropping the image. References are read incrementally and the step's budgets stop that reading: every user image block goes through `resolveAttachmentImages()` with `binding.imageTokenBudget` (default `DEFAULT_IMAGE_REQUEST_TOKENS_BUDGET`) for dimensioned images and `binding.imageBytesBudget` (default `DEFAULT_IMAGE_REQUEST_BYTES_BUDGET`) for unsized ones, which keeps the longest fitting prefix and turns the rest, last image first, into `[image omitted: …]` text blocks. The token side uses `estimateImageTokensFor(route.provider, ref)` (provider-aware heuristic, not provider billing); the sum over the images actually inlined becomes `request/header.imageTokens`. Offloading is decided on the estimate (or the bytes actually read), never on the whole storage.

The turn writes `user/message` through `record.appendUserMessage()`, not the synchronous `append()`: the async write is what normalizes an inline image into an attachment reference, and plain-text turns take the same path. A `user/message` carrying a source label (`queue` / `steer`) uses this entry too; the label is written to the event only and never changes what the model sees.

### present blocks

When `ctx.present` is mounted, every assistant text delta goes through `PresentSplitter` from `@new-harness/present` before it becomes `loop/delta` or part of the recorded `assistant/message`: a `<present>…</present>` block is removed from the visible text and never lands in the record as prose. After `assistant/message` is written, each parsed block is handed to `ctx.present.accept(record, payload)` after `assistant/message`, which validates it against the live catalog and writes exactly one `present/action` or `present/failed` event. With no `ctx.present` mounted there is no splitter and the reply is recorded verbatim. The protocol is not a tool call: it works in `single` (chat) as well, where the loop exposes no tool surface at all.

### Steering

`ctx.agentLoop.steer(agent, text)` only works for a **running** turn: the driver appends a `user/message` (source `steer`) to that turn's record, so the next step's history sees it, while the request already built and streaming is unaffected. It never opens a turn, never closes the running one, and never changes the agent phase. With no turn in progress (including right after `turn/end`) it returns `false`, and the caller reports that instead of writing the message into a log position nobody will read. Queueing is a different path: `Harness.queueMessage()` from `bundle-base` sends the message into the agent inbox after the turn ends and is consumed by an ordinary turn; steering never goes through the inbox.

### Checkpoints

When `ctx.sessionPersistence` is mounted, the loop calls `flush()` before three barriers:

1. **Before the model request**: after `request/header` / `request/snapshot` are written and before `ctx.llm.streamResolved` is called;
2. **Before every top-level tool body**: `tools.execute()` calls `onStart` right before running a call, and the loop appends `tool/call { callId, name }` there and flushes. The `assistant/message` carrying `toolCalls` and the first `tool/call` therefore land in the same flush, and every later tool body gets its own `tool/call` flushed before it runs (nested tools reuse the outer checkpoint);
3. **Before the next step**: each step flushes the previous response/results before building the next request.

A failed flush fails closed: the turn fails, and **no** model request is sent, **no** tool body runs, and **no** next step starts. The failure writes **no** `checkpoint/failed`: the commit point already sits on `append()`, so it is thrown on the spot and the stack is the context (old logs that contain the event stay readable). Without a persistence service the checkpoint is a no-op.

A checkpoint guarantees "work already written to the record is not lost", not "external side effects happen exactly once". Recovery can tell the two cases apart because `tool/call` is written before the body runs: an interrupted call that has a `tool/call` may have executed, so `repairDanglingToolCalls()` appends a `tool/result` whose content starts with `TOOL_OUTCOME_UNKNOWN:` and `isError: true` (derived history never treats it as success, replay never re-runs the side effect, and nothing retries automatically; verify the side effects before retrying). A call with no `tool/call` never started, so its repaired result starts with `TOOL_NOT_STARTED:` and retrying it is safe. Before a new turn (and in the persistence backend's `open()`) the loop runs the repair; calls that already have results are untouched. An unfinished assistant stream is transient and outside the checkpoint.

### Streaming

Each step consumes `ctx.llm.streamResolved` instead of waiting for a whole reply, passing an `onAttempt` report handler. `text-delta` events are re-emitted as `loop/delta(agent, text)` for incremental UIs, and the same events are aggregated into one `assistant/message` record entry. `tool-call` events and the `done` terminal event are collected the same way; an `error` or `aborted` terminal event fails the step. An `image` event from the stream is stored through `ctx.attachments.put()` and the resulting reference is written into that `assistant/message.blocks` next to the text block (with no attachment service the step fails explicitly instead of dropping the picture); those references are what the next request hands to the adapter as `[image <id>]` placeholders. `done.reasoning`, when present, is collected in arrival order and written into the same `assistant/message.blocks` ahead of the text and image blocks; the loop passes the blocks through unchanged so a later request can replay them. A `done` with `finishReason: 'length'` while tool calls were collected is a truncated tool call: the step writes the assistant content produced so far without `toolCalls`, writes a failed `step/end`, and fails the turn without executing any tool. The registry guarantees the stream ends in a terminal event, so the step never waits for an ending that will not come. Record and persistence formats do not change.

### Failure accounting

```text
onAttempt(report):                       // fires once per real provider call
  append assistant/attempt { step, attempt, provider, model, outcome, error?, usage?, firstTokenMs?, durationMs? }
  add report.usage to the budget
for await (event of llm.streamResolved(...)):
  text-delta -> append to text; emit loop/delta
  tool-call  -> collect
  done       -> finishReason; collect reasoning
  error      -> throw LlmError(failure)
  aborted    -> throw LlmError(failure)
```

The report callback is the only place attempts are written, so the record holds exactly one `assistant/attempt` per real provider call and a failed terminal event never adds a second line. The same counter keeps retries and fallback hops visible: attempt N is a real call, and its `provider`/`model` are where that call actually went. `firstTokenMs` and `durationMs` are copied verbatim from the registry report — integers measured with the registry's injectable clock — so an attempt without any event records only `durationMs`; the loop never measures time itself. A call that never reaches a provider (a request that fails to build, a cancelled queue wait) records no attempt; the failure still surfaces as `step/end` / `turn/end` with the error text. `LlmError.failure` keeps the stable code for callers that branch on it.

A `done` event whose `finishReason` is `length` while the step collected tool calls is a truncated tool call. The loop writes the assistant content produced so far — text and reasoning/image blocks, never `toolCalls` — appends `step/end { index, toolCalls: 0, outcome: 'failed', error: 'model output truncated (finishReason=length) before tool calls completed' }`, and rethrows, so the turn ends `failed` and no tool executes.

### Compaction

The loop does not compress history and has no compaction policy. Compaction is a listener on `loop/before-step` that appends replacement events (`compaction/prune` / `compaction/checkpoint`) to the record; the step's derived history then folds those spans, and `replayRequests()` rebuilds the same history because folding lives in the record. On a context-window overflow the same service gets one recovery chance through `loop/context-overflow`, returning `true` after it has written a checkpoint. The dependency points one way: compaction consumes the loop's `before-step`/overflow events and the record's fold; the loop never imports it.

### Tool failure compensation

If `ctx.tools.execute()` rejects — a cancel aborts the batch, or the executor itself throws — the record already contains an assistant message that requested those calls. Leaving it unanswered would make the next request illegal, so the loop appends one `tool/result` per requested call with `content: "tool execution failed: <detail>"` and `isError: true`, then rethrows. The turn still fails — the error reaches `host.fail()` — but the log stays replayable. A failed `tool` checkpoint is the exception: the tools did not run, so the loop writes no synthetic results and rethrows the `CheckpointFailure`; the calls stay dangling until the next turn's repair marks them `TOOL_OUTCOME_UNKNOWN` (which is accurate, since a `tool/call` for them was already flushed).

A tool's own failure does not take that path: `execute()` already converts it into a normal `isError` result, which is written back and the turn continues.

### Binding validation

`readBinding()` accepts only `{ record, route, mode, selection?, controls?, maxParallelToolCalls?, toolFilter?, systemPrompt?, imageBytesBudget?, imageTokenBudget?, budget? }` with a non-empty record id, a route object with non-empty `provider` and `model`, a required `mode` that normalizes to a valid contract, a `selection` that also carries non-empty provider/model (and a non-empty `reasoningEffort` when present), a `toolFilter` that must be a function, a `systemPrompt` that must be a string, positive integers for the concurrency limit and both image budgets, and a `budget` state whose limits are positive integers and whose `used` counters are non-negative numbers. It runs inside the per-turn `try`, so every failure message below becomes an `agent/error` and the agent returns to `idle`; the loop itself keeps taking input.

- `agent loop driver payload must be an object with { record, route }`
- `agent loop binding.record must be a non-empty record id`
- `agent loop binding.route must be an object with { provider, model }`
- `agent loop binding.route must contain non-empty provider and model strings`
- `agent loop binding.mode is required; resolve a mode and pass it to the driver`
- `agent loop binding.selection must be an object with { provider, model }`
- `agent loop binding.selection must contain non-empty provider and model strings`
- `agent loop binding.selection.reasoningEffort must be a non-empty string`
- `agent loop binding.route must contain non-empty provider and model strings`
- `agent loop binding.maxParallelToolCalls must be a positive integer`
- `agent loop binding.toolFilter must be a function`
- `agent loop binding.systemPrompt must be a string`
- `agent loop binding.budget.limits.maxTotalTokens is required`
- `agent loop binding.budget.used.inputTokens/outputTokens must be non-negative numbers`
- `agent loop binding.imageBytesBudget must be a positive integer`
- `agent loop binding.imageTokenBudget must be a positive integer`
- `agent loop record "<id>" is not registered in ctx.records`

Because validation happens before the user message is appended, a turn rejected this way leaves the record untouched.

### Cancel and dispose

`cancel(cause, keepInbox)` ignores its arguments and aborts the in-flight `AbortController`. If the abort lands during a model call, the stream ends with an `aborted` terminal event, the attempt report records it with `outcome: 'cancelled'` and an `ABORTED: …` error, and the throw becomes an `agent/error`; if it lands during a tool batch, `ctx.tools.execute()` rejects, the loop writes `isError` results for the unanswered calls, and the error still becomes an `agent/error`. `dispose()` closes the driver and aborts as well; the loop then exits on the next `take()` rejection. Neither method touches the record directly.

### What the record holds

A completed tool turn is journaled in the only shape the loop ever writes:

```text
#0  user/message       'read README.md'
#1  assistant/attempt  { step: 1, attempt: 1, provider: 'deepseek', model: 'deepseek-chat', outcome: 'completed', usage: { inputTokens: 12, outputTokens: 4 }, firstTokenMs: 210, durationMs: 640 }
#2  assistant/message  '' with toolCalls [{ callId: 'c1', name: 'read_file', arguments: '{"path":"README.md"}' }]
#3  tool/call          { callId: 'c1', name: 'read_file' }
#4  tool/result        'read:README.md'
#5  assistant/attempt  { step: 2, attempt: 1, provider: 'deepseek', model: 'deepseek-chat', outcome: 'completed', usage: { inputTokens: 21, outputTokens: 6 }, firstTokenMs: 180, durationMs: 520 }
#6  assistant/message  'It documents the package.'
```

Every request in the turn is rebuilt from this log, and the log is the only durable product of a turn.

A tool that returns images writes `tool/result.blocks` next to `content` (the same `{ type: 'text' }` / `{ type: 'image', attachment }` blocks a user message uses). The loop accepts only existing attachment references from the tools service; the record keeps the reference and the next request hands it to the adapter, which maps it to a deterministic `[image <id>]` text placeholder for the text-only `tool` role.

An assistant reply that carried reasoning writes it as `assistant/message.blocks` in the order reasoning, text, and image references; the blocks are derived back into the next request unchanged, so an adapter that can replay signed reasoning receives it from the assistant history. A truncated tool call (`finishReason: 'length'` with collected calls) writes only those content blocks, never `toolCalls`.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `AgentLoop` service and driver registration; `LoopDriver` with binding validation, the turn/step loop, `loop/before-step` / `loop/context-overflow`, terminal-event handling, the one-shot overflow retry, tool execution, and error compensation; `CONTEXT_WINDOW_FAILURE_CODE` / `CONTEXT_WINDOW_FAILURE_TEXT` |
| [`src/request.ts`](src/request.ts) | `buildRequest()` — the single request construction point (history translation with the `@new-harness/llm` message constructors, context assembly, `prepareCall()`, system message, user-attachment resolution with the per-request image budgets) — plus `toLlmMessage()`, `requestHeader()`, `requestSnapshotHash()`, `requestSnapshotEvent()`, `assertSnapshotFormat()` and `replayRequests()`; `BuildRequestInput`, `BuiltRequest`, `RequestHeader`, `RequestSnapshot`, `RequestSnapshotEvent`, `ReplayedRequest`, `DEFAULT_IMAGE_REQUEST_TOKENS_BUDGET`, `DEFAULT_IMAGE_REQUEST_BYTES_BUDGET` |
| [`src/types.ts`](src/types.ts) | `LoopBinding`: `record`, `mode`, `route`, optional `selection` (the session-level `ModelSelection` the assembly layer updates in place), `maxParallelToolCalls`, `imageTokenBudget`, `imageBytesBudget`, and the caller-owned `budget` state (`LoopBudgetState`); `LoopBeforeStepEvent` / `LoopContextOverflowEvent` for the two request-path events |
| [`tests/loop.spec.ts`](tests/loop.spec.ts) | the behavior contracts: rounds and history, binding failures, provider failures and stable codes, cancel, dispose, tool turns, long tool loops, injection, schemas, the per-step tool face, the request shape, and request snapshots with their rebuild |
| [`tests/mode.spec.ts`](tests/mode.spec.ts) | the mode contracts: `single` has no tool surface, a tool call under `single` fails closed, `tool-loop` without the tools capability fails, missing required capabilities fail, and `sequence` runs plan → execute |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The package-level contract is enough for most consumers; read these when you need the surrounding mechanics or the design this package follows.

- [`src/index.ts`](src/index.ts) — the driver: one validation function, one run loop, one turn function.
- [`src/request.ts`](src/request.ts) — the one place a step's `ChatRequest`, `request/header` and `request/snapshot` are constructed, and the `replayRequests()` side that rebuilds them from a record.
- [`tests/loop.spec.ts`](tests/loop.spec.ts) — the behavior contracts, driven by a scripted provider with no network.
- [`tests/mode.spec.ts`](tests/mode.spec.ts) — the mode execution contracts for `single`, `tool-loop` and `sequence`.
- [`@new-harness/mode`](../mode/README.md) — the capability organization contract this package executes.
- [`@new-harness/llm-token-meter`](../../llm/token-meter/README.md) — the local input-token estimate written into `request/header`, and the replay that turns those headers into a context-pressure series.
- [`src/types.ts`](src/types.ts) — the binding's required and optional fields.
- [`tmp/loop-demo.ts`](../../../tmp/loop-demo.ts) — a runnable ReAct turn: scripted provider, one tool, no network.

-----

<a id="model-experience"></a>
## Model Experience

This package makes every model request a turn needs; the request shape is the observable contract.

### What the model sees

One request per step: a leading system message built from the context sections (omitted when `assembly.system` is empty), the history derived from the record, injected text as user messages placed before the last user message, and the tool declarations from the context assembly. Tool calls are written back as `tool/result` messages with their `callId`, and the assistant message that requested them is replayed with `toolCalls` intact, so the model sees its own plan on the next step. Assistant reasoning blocks from earlier replies are replayed to the adapter with their signatures intact. Each step also writes the non-derivable half of that request into `request/snapshot`, so the exact request can be rebuilt from the record and compared with what was sent.

### Token effect

Nothing textual is truncated or summarized by this package. History grows by at least two events per tool step and is re-sent in full at every step, so token cost grows with the number of steps and with the record's length. Every step writes a local estimate of its own input into `request/header` — the total, the four-part `estimate` breakdown, and `contextWindow` when the model capability declares one — and that estimate is measurement only: no truncation or request body reads it, and a compaction listener is free to read it as its pressure input. Images are the one input the request itself is bounded by: dimensioned images are estimated per provider (`estimateImageTokensFor`) against `imageTokenBudget`, unsized images against `imageBytesBudget`, and either budget drops the newest images (see [Images and the per-request budget](#images-and-the-per-request-budget)). The session `budget` does not shape requests: it only accumulates the `usage` the provider reports and stops the turn once a limit is crossed.

### KV Cache effect

The system message is assembled fresh each step but stays byte-identical while the section registry and variables are unchanged, so the request prefix is cache-friendly within a turn. History is append-only between steps, and injected content is inserted before the last user message rather than at the end, so the earlier prefix is preserved.

<a id="known-limitations"></a>
## Known Limitations

These are current constraints of the contract, not a task backlog.

- **One turn at a time, one driver.** Each agent processes its FIFO serially; there is no parallelism across turns, no sub-agents, no fan-out, and no recursion.
- **Retry, backoff and fallback live in `ctx.llm`, not here.** The loop makes one logical call per step: the registry's provider policy decides retries, backoff waits and fallback targets, and reports each real attempt back to the loop. The loop writes those reports as `assistant/attempt` lines (real route, outcome, usage) and never retries on its own except for the single context-window overflow retry described above; a call whose retries and fallbacks are exhausted fails the turn, with the failure code preserved in `assistant/attempt` and in `LlmError.failure`.
- **No windowing by request size.** Every step sends the history derived from the record; the loop itself has no size budget and drops nothing. Compaction is a separate listener on `loop/before-step` that writes replacement events into the record (see [Compaction](#compaction)). `LoopBinding.budget` is a session-usage gate, not a request-size budget. The loop does write its own input estimate into `request/header` (`estimatedInputTokens`, `estimate`, and `contextWindow` when the model capability declares one), but nothing reads it back.
- **Budget state is caller-owned.** The loop mutates `used` and reads `limits`, but does not persist them; resume correctness depends on the assembler rebuilding `used` from the record. A provider that reports no `usage` is invisible to the gate, and `used` only counts what the record holds (`assistant/attempt.usage`, failed and cancelled attempts included).
- **Deltas are the only streaming surface.** Text deltas are emitted as `loop/delta`; tool calls, usage and the terminal event are only visible in the record and in the final step result.
- **Failure text is `<CODE>: <message>`, with one stable exception.** `assistant/attempt.error` is a flat string for replay, not a structured object; the structured code lives in the thrown `LlmError.failure`. A `CONTEXT_WINDOW` failure keeps the stable code and replaces the message with `CONTEXT_WINDOW_FAILURE_TEXT`; the provider's raw text goes to the log-only `assistant/attempt.errorDetail` and never reaches `agent/error` or a rendered card.
- **No built-in step/turn budget.** A model that keeps requesting tools keeps the turn going until it stops, the user cancels, or the turn fails; the loop does not impose a step cap or preset a runaway policy.
- **A truncated tool call fails the step.** When the provider ends with `finishReason: 'length'` after collecting tool calls, the calls are incomplete: the loop executes nothing, writes the assistant text/reasoning blocks without `toolCalls`, records a failed `step/end`, and fails the turn. The partial reply cannot be continued automatically.
- **Binding validation is per turn, not per create.** A bad binding is reported as `agent/error` on every input instead of failing `create()`.
- **Mode capability checks cover what the loop can observe.** The organization requirements (`model`, and `tools` for `tool-loop`) and the runtime `required` services (`model`, `tools`, `attachments`, `approval`, `sandbox`) are enforced here; `memory`, `skills` and `mcp` are declarations without a runtime service to query, so their availability is the assembly layer's check. `sequence` runs its phases in order with no per-phase policies, retries or rollback.
- **The session-level selection only applies when the binding carries `selection`.** Without it `route` is fixed; with it the loop re-reads the object before every request, so a switch between steps of the same turn applies from the next step. `selection` does not check that the provider is registered or the model is in any catalog — `ctx.llm` reports that at call time.
- **The driver holds no state of its own.** Anything not written to the record — including injects not yet drained — cannot be recovered; a new agent bound to the same record continues from the log, but an in-memory context is lost with the old agent.
- **`request/header.tools` records names only.** It holds the step's tool names in schema order, not the schemas themselves; the full schemas of the step live in `request/snapshot.tools` (written only when the non-derivable inputs change). Call arguments are in the assistant message that requested them.
- **The snapshot does not carry messages.** Rebuilding a step needs the record-derived history as of that step; a later edit to history events changes the rebuild. The rebuild also mirrors `ctx.context.assemble()`'s injection placement — a hook or context change that rewrites messages would make the rebuilt request differ from what was sent. A log written with the removed nested `snapshot.compacted` field is rejected at the `replayRequests()` entry instead of being replayed.
- **Replay materializes images only from supplied bytes.** `replayRequests()` is pure and performs no I/O. With `{ images }` it re-applies the recorded `imageKept` plan and yields the exact wire messages for that step; without it the rebuilt request keeps `ImageAttachmentRef` blocks so `verifySession()` stays disk-free. A kept image missing from the map is an error, not a silent reference. Logs written before `imageKept` / header budgets existed fall back to replaying all images and the default budgets, so their omission decisions may not match the original request.
- **The image budgets are per request, per step.** `LoopBinding.imageTokenBudget` (default `DEFAULT_IMAGE_REQUEST_TOKENS_BUDGET`, 4096 estimated tokens) bounds dimensioned user images and `LoopBinding.imageBytesBudget` (default `DEFAULT_IMAGE_REQUEST_BYTES_BUDGET`, 8 MiB of decoded bytes) is the fallback for unsized ones; overflow is replaced from the last image backwards by `[image omitted: <name or id>, ~<tokens> tokens, budget <budget> tokens]` or `[image omitted: <name or id>, <size> bytes, budget <budget>]`. The token estimate is provider-aware (`openai`/`deepseek` low/high, `anthropic` pixels/750, generic 512-tile fallback) but still a local budgeting heuristic: it is not the provider's billed token count, and `request/header.imageTokens` records the same heuristic. The record keeps references only; `request/snapshot.imageKept` plus the header's effective budgets record the decision, so replay can rebuild the same inline/omitted split when given the bytes. Omitted images stay in the derived history; tool/assistant image references are never inlined or budgeted.
- **Files are labels, not content.** A user file block becomes `[file <name|id>]` text in the outgoing request and the loop never reads its bytes; nothing extracts a document's text, summarizes it, or counts it against a budget. The label is all the model sees, and the same label is re-derived from the reference at every step.
- **Compaction lives outside this package.** The loop stores no compressed output; a compactor writes replacement events into the record, and the record's fold applies them. If no listener clears an overflow, the turn ends with the stable `CONTEXT_WINDOW` text instead of a best-effort request.
- **The header holds prepared values, not the wire body.** Adapters may add a provider default (Anthropic's `max_tokens: 4096`) or omit an unsupported parameter (Anthropic's `temperature` under thinking); replaying the header reproduces the `ChatRequest` handed to the adapter, not necessarily the bytes on the wire.
- **Compensation results are synthetic.** When a tool batch is aborted, the `tool/result` entries read `tool execution failed: <detail>`; the original cause is only visible in the `agent/error`, not in the log. A failed `tool` checkpoint is the exception: it writes no synthetic results at all, and the calls are repaired as `TOOL_OUTCOME_UNKNOWN` at the start of the next turn.
- **No persistence.** Records live in `ctx.records` in memory; the loop neither writes nor reads anything beyond that service.
- **The newest registered driver wins.** If another package registers a driver factory after the loop, `create()` uses that one; the loop does not detect or report the conflict.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- `npm run check` — TypeScript plus the export JSDoc gate.
- `npm test` — contract tests under `packages/**/tests/*.spec.ts`.
- `npx tsx tmp/loop-demo.ts` — prints a scripted ReAct turn's record events, derived history, and agent phase; no network.

The driver executes one organization at a time and reacts to the mode instead of hard-coding a topology. Adding recursion or a second model call shape still means writing a different driver and registering it, not growing this file; changing how capabilities are organized means writing another mode, not another driver. Compaction is a listener on `loop/before-step` plus the record's replacement fold; choosing or building one is not this driver's job. The contract tests under `tests/` are the reference for the behavior described above.

</details>
