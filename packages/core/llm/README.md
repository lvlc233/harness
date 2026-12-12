---
description: "The `LlmRegistry` service behind `ctx.llm`: provider registration by route, a model catalog discovered from each provider endpoint and cached in the registry, adapter-resolved exact model capabilities for call preparation, call-parameter validation, minimal request validation including text/reasoning/image/file content blocks, deep-frozen requests, a per-provider policy engine (retry classification, fallback targets, per-attempt rate limits), per-attempt reports with first-token and total timing, immutable message constructors for plugins and SDKs, passthrough streaming that always ends in exactly one terminal event with a stable failure code, reply aggregation, and the six `LLM_*` error codes."
kind: "package-reference"
---

# @new-harness/llm

English | [中文](README.zh.md)

## Summary

`@new-harness/llm` provides `ctx.llm` — an `LlmRegistry` service that owns a provider registry, validates a `ChatRequest` against a minimal contract, deep-copies and freezes it, builds a provider for `route.provider`, and then either forwards that provider's `StreamEvent` stream untouched or aggregates it into a `ChatReply`. `LlmMessage.content` is `LlmContent`: a plain string, or a non-empty array of content blocks — this slice carries `text`, `reasoning`, `image`, and `file` blocks, where a `reasoning` block is assistant-only and may carry a provider signature, and an image is either an attachment reference or the compatible inline base64 form. A user turn can therefore hand the model a picture without changing any text-only request bytes; the loop resolves references before dispatch, while the registry and adapters still see inline bytes. The registry checks only the block structure; each adapter owns the wire mapping. Every stream it forwards ends with exactly one terminal event — `done` on success, `error` on failure, `aborted` on cancellation — and adapters classify their failures through `LlmProviderError`, so callers branch on stable codes instead of parsing messages. A per-provider policy turns one logical call into a bounded sequence of attempts: retry retryable failures for the same target, fall back to other registered providers, and queue attempts against per-provider concurrency and per-minute quotas while every real attempt is reported to an optional `onAttempt` callback. It holds no model connection and performs no HTTP: providers are registered from outside and keep their connection details in their own closures. A provider can also be mounted from a descriptor — identity, environment-variable names, and optional `resolveModel` / `probeModels` hooks — with an optional configuration overlay. The model catalog has exactly one source: `refreshModels(provider)` asks the descriptor's `probeModels` and caches the answer, so `listProviders()`, `listModels()`, and `resolveModel()` read a discovery cache that starts empty and is cleared by `configure()`. The call face is separate: `prepareCall()` awaits the adapter's `resolveModel` hook for that exact model's capabilities, validates or materializes call controls (`reasoningEffort`, `maxTokens`, `temperature`, `stop`) against what it returns without inventing defaults, and treats a missing hook or an undefined answer as “model not listed” (no model-level validation). Discovery only fills the directory; it never feeds the call face. Mount it when a loop, a tool executor, or a UI needs one provider-neutral way to call a model. Mounting the service starts nothing; until a provider is registered, `stream()` throws `LLM_NO_PROVIDER` and `call()` rejects with it. Plugins and SDKs build requests with the four exported message constructors — `systemMessage`, `userMessage`, `assistantMessage`, `toolResultMessage` — which validate the minimal message shape and return a deep-copied, frozen `LlmMessage`; each real attempt report also carries the injectable-clock timings `firstTokenMs` and `durationMs`.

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

### Mount the service and register a provider

`LlmRegistry` extends Cordis `Service`, registers itself as `ctx.llm`, and is the package default export. A provider is any object with a single `stream(request, signal?)` method returning an async iterable of `StreamEvent`; a factory builds one per call.

```text
import { Context } from 'cordis'
import LlmRegistry from './src/index.ts'
import type { LlmProvider } from './src/index.ts'

const ctx = new Context()
await ctx.use(LlmRegistry) // provides ctx.llm

const off = ctx.llm.register('stub', (route): LlmProvider => ({
  async *stream(request, signal) {
    yield { type: 'text-delta', text: 'hi' }
    yield { type: 'done', finishReason: 'stop' }
  },
}))
```

### Mount a provider from a descriptor

When a provider also has a stable identity and can be asked which models it serves, mount it with `mountProvider(descriptor, build, config?)`. The descriptor is validated synchronously; an invalid one throws `LLM_INVALID_REQUEST` naming the exact field. The builder is called once per attempt with the frozen route and the currently effective configuration.

```text
import type { LlmProviderBuilder } from './src/index.ts'

const build: LlmProviderBuilder = ({ route, config }) => ({
  async *stream(request, signal) {
    yield { type: 'text-delta', text: `via ${config.baseURL ?? 'default'}` }
    yield { type: 'done', finishReason: 'stop' }
  },
})

const off = ctx.llm.mountProvider(
  {
    id: 'stub',
    label: 'Stub',
    settingsKey: 'stub',
    defaultBaseURL: 'https://api.stub.test',
    baseURLEnv: ['STUB_BASE_URL'],
    apiKeyEnv: ['STUB_API_KEY'],
    probeModels: async () => [
      {
        id: 'stub-1',
        label: 'Stub One',
        contextWindow: 8192,
        maxOutputTokens: 256,
        reasoningEfforts: [{ id: 'low' }, { id: 'high', label: 'High' }],
        inputModalities: ['text'],
        systemPromptUpdate: 'in-history',
      },
    ],
  },
  build,
  { baseURL: 'https://proxy.stub.test/v1' },
)
```

The descriptor carries no model list. Mounting leaves the catalog empty; `refreshModels('stub')` calls `probeModels` with the provider's current configuration and caches whatever it returns. The catalog lists structure only: every number, effort, and modality is whatever the endpoint put there. The registry never guesses a `contextWindow`, a `maxOutputTokens`, or a default effort, and a provider that is never refreshed simply has an empty catalog.

The cache is the display face: it feeds `listProviders()`, `listModels()`, and `resolveModel()`, and it is the only thing those three read. The call face is the optional `resolveModel` hook — an async `(input) => LlmModelInfo | undefined` that answers for one exact model from whatever source the adapter trusts. `prepareCall()` awaits it to validate `reasoningEfforts` and cap `maxTokens`. Without the hook, or when it returns `undefined`, the model is treated as unlisted at call time regardless of what the discovery cache holds; provider configuration defaults still apply. A hook that fails, returns an invalid capability shape, or returns an id that differs from the requested model rejects with `LLM_PROVIDER_FAILED` rather than silently degrading to “unlisted”.

### Inspect and configure providers

`listProviders()` returns one view per registered provider in first-registration order, with the descriptor fields, the discovery cache, and the configuration state. `listModels(provider?)` returns one provider's cached catalog, or every catalog concatenated with duplicate ids kept only on first occurrence. `resolveModel(route)` looks one model up by id and returns `undefined` when the provider or the id is unknown — the catalog is metadata, not a whitelist, and this method only reads the cache: `prepareCall()` does not consult it. No view ever contains a key — neither a `config.apiKey` nor an environment value — only the environment-variable names that can hold one.

```text
ctx.llm.configure('stub', {
  baseURL: 'https://proxy.stub.test/v2',
  apiKeyEnv: 'STUB_PROXY_KEY',        // an environment-variable name
})
// or hand the registry the key itself; the two are mutually exclusive
ctx.llm.configure('stub', { apiKey: 'sk-from-config-store' })
await ctx.llm.refreshModels('stub')          // refill the cache for the new endpoint
const providers = ctx.llm.listProviders()    // [{ id, label, ..., models, configured, error?, catalogError?, policy? }]
const models = ctx.llm.listModels('stub')    // the cached discovery result, empty until refreshed
const model = ctx.llm.resolveModel({ provider: 'stub', model: 'stub-1' })
```

A configuration is validated without throwing: `baseURL` must be a non-empty `http://` or `https://` URL, `apiKeyEnv` a non-empty string, `apiKey` a non-empty string that must not be combined with `apiKeyEnv` (a credential has exactly one source), and the optional provider defaults `reasoningEffort` (non-empty string), `maxTokens` (positive integer), and `temperature` (finite number in `[0, 2]`) follow the same checks as call controls. The optional `policy` is validated structurally too: `retry.attempts` a positive integer, the two backoff values non-negative integers, every fallback target a non-empty provider id with an optional non-empty model, and both `limits` values positive integers. When it fails, the provider's view gets `configured: false` and an `error` naming the field; the previous good configuration is left untouched, other providers keep working, and calling that provider throws `LLM_PROVIDER_CONFIG`. Configuring an unregistered provider throws `LLM_NO_PROVIDER`. A valid configuration replaces the previous one and clears the error. Either way the call clears that provider's discovery cache — `models` becomes an empty array and `catalogError` disappears — because the endpoint may have moved. `configError(config)` is exported for hosts that must validate a configuration before persisting it: it returns the first problem or `undefined`, and a host that writes `apiKey` to disk can call it before touching the file.

### Retry, fallback, and rate limits

A provider configuration may carry `policy`, the failure policy the registry executes on every call that routes to that provider:

```text
ctx.llm.configure('deepseek', {
  policy: {
    retry: { attempts: 3, baseDelayMs: 250, maxDelayMs: 4000 },
    fallback: [{ provider: 'openai', model: 'gpt-4o' }],
    limits: { concurrency: 4, requestsPerMinute: 60 },
  },
})
```

`retry.attempts` is the maximum number of calls to that target, including the first; the two delay values are optional. `fallback` lists targets tried in order after the primary provider's retries are exhausted or its failure is not retryable; a target without `model` keeps the request's model, and the chain always starts at the provider the request routes to — only that primary provider's fallback list is used. `limits` caps concurrent attempts (`concurrency`) and attempt starts inside a 60-second sliding window (`requestsPerMinute`); over-limit attempts queue instead of failing, and a queued attempt is cancelled by the caller's signal.

Which failures are retried:

| Failure code | Retried within the target? | After the target gives up |
|---|---|---|
| `RATE_LIMIT` | yes | next fallback target, or the call ends failed |
| `PROVIDER_ERROR` | yes | next fallback target, or the call ends failed |
| `AUTH`, `MISSING_CREDENTIAL`, `INVALID_REQUEST`, `CONTEXT_WINDOW` | no | next fallback target immediately |
| `ABORTED` | no | the call ends cancelled; no fallback |

The backoff after a failed retryable attempt is `baseDelayMs * 2^(n-1)` (default `baseDelayMs` 250), capped by `maxDelayMs`. A `RATE_LIMIT` failure whose `LlmProviderError` carries `retryAfterMs` waits `max(backoff, retryAfterMs)`; the cap does not shorten the endpoint's requested wait. Every wait is cancelled by the caller's signal.

Limits are per provider and shared across calls, and they are charged per attempt, not per logical call: a retry and a fallback target each take quota from their own provider. A chain slot whose provider is not registered takes no quota and produces no report; the slot counts as failed and the chain moves on.

### Observe attempts

`stream()`, `streamResolved()`, and `call()` accept `{ signal?, onAttempt? }`. `onAttempt` receives one `LlmAttemptReport` per real provider call — successes included — with a 1-based `attempt` counter that runs continuously across retries and fallback targets. It may return a `Promise`, which the registry awaits before the stream continues, and **its errors are not swallowed**: an observer hiding a failure would drop a real reason why the call failed, so the call fails:

```text
await ctx.llm.call(request, {
  onAttempt: (report) => {
    // { attempt: 1, provider: 'deepseek', model: 'deepseek-chat', outcome: 'failed',
    //   error: { code: 'RATE_LIMIT', message: 'slow down' },
    //   firstTokenMs: 180, durationMs: 240 }
    // { attempt: 2, provider: 'openai', model: 'gpt-4o', outcome: 'completed',
    //   usage: { inputTokens: 120, outputTokens: 40 },
    //   firstTokenMs: 320, durationMs: 910 }
  },
})
```

`outcome` is `completed`, `failed`, or `cancelled`; failed and cancelled reports carry `error: { code, message }`, completed ones carry `usage` when the provider reported it. `firstTokenMs` is the integer number of milliseconds from the start of the attempt to its first non-terminal event, and `durationMs` is the integer number of milliseconds from that start to the terminal event. Both are measured with the registry's injectable `now()`, so a test with a fake clock gets deterministic values. An attempt that produced no event at all reports `durationMs` only — there is no `firstTokenMs` key. The callback is observational: an exception it throws is swallowed and does not change the call's result. Attempts that never reach a provider produce no report — a queued attempt cancelled before admission, a chain slot with no registration, or a provider builder that throws.

### Prepare call controls

`prepareCall(route, controls?)` is async: it validates the controls, awaits the adapter's `resolveModel` hook for the exact model, and resolves to `{ route, model?, reasoningEffort?, maxTokens?, temperature?, stop? }`, frozen, ready to spread into a request. It never mutates a request and never calls a provider. The model lookup is the call face — the discovery cache is not consulted here; `resolveModel()` remains the cache lookup for `/api/models` and UI listings.

```text
const prepared = await ctx.llm.prepareCall(
  { provider: 'stub', model: 'stub-1' },
  { reasoningEffort: 'high', temperature: 0.2, stop: ['END'] },
)
// { route: { provider: 'stub', model: 'stub-1' }, model: {...}, reasoningEffort: 'high', temperature: 0.2, stop: ['END'] }

const request = {
  ...chatRequest,
  route: prepared.route,
  ...(prepared.reasoningEffort === undefined ? {} : { reasoningEffort: prepared.reasoningEffort }),
  ...(prepared.maxTokens === undefined ? {} : { maxTokens: prepared.maxTokens }),
  ...(prepared.temperature === undefined ? {} : { temperature: prepared.temperature }),
  ...(prepared.stop === undefined ? {} : { stop: prepared.stop }),
}
```

Values resolve in layers: explicit `controls` first; `maxTokens` then falls to the adapter-resolved capability's `maxOutputTokens` and only then to the provider configuration's `maxTokens` (a provider default is ignored while the adapter declares a cap); `reasoningEffort` and `temperature` fall to the provider configuration. `stop` has no fallback layer at all: a provider configuration cannot declare stop sequences, the capability does not carry them, and the returned list is a frozen copy of the explicit controls array. The controls themselves are checked first — a given `reasoningEffort` must be non-empty, a given `maxTokens` a positive integer, a given `temperature` within `[0, 2]`, a given `stop` a non-empty array of non-empty strings, otherwise `LLM_INVALID_CALL_CONFIG`. When the adapter has no `resolveModel` hook or returns `undefined`, the merged controls come back unchanged and no model-level check runs: an unlisted id is still callable, and provider configuration defaults still apply. When the hook returns capabilities, a declared `reasoningEfforts` list must contain the result (its ids are named in the error otherwise), a declared `maxOutputTokens` caps `maxTokens` and rejects a larger explicit value, and anything not declared stays `undefined` rather than being guessed. The optional third argument is an `AbortSignal`: it is forwarded to the adapter's `resolveModel` hook so a network lookup can be cancelled, an already-aborted signal rejects before the hook runs, and an abort during lookup surfaces as `AbortError` (the loop records that turn as cancelled, not failed).

### Call once and get a reply

```text
const reply = await ctx.llm.call({
  route: { provider: 'stub', model: 'stub-1' },
  messages: [{ role: 'user', content: 'hello' }],
  maxTokens: 64,
  temperature: 0.2,
})
// { text: 'hi', toolCalls: [], finishReason: 'stop' }
```

### Carry an image or a file with a message

`LlmMessage.content` is a plain string or a non-empty array of content blocks. Four block types exist: `{ type: 'text', text }`, a `reasoning` block, an `image` block, and a `file` block. The `reasoning` block is `{ type: 'reasoning', text, signature? }`: it appears only on `assistant` messages and holds text the model produced before its reply — Anthropic thinking or OpenAI-compatible `reasoning_content`. `signature` is the provider's replay credential; a block without one cannot be replayed to a protocol that requires signatures. Adapters return reasoning as complete blocks on the `done` event (`done.reasoning`), not as incremental events. The `image` block has two shapes — `{ type: 'image', attachment }`, where `attachment` is an `ImageAttachmentRef` from `@new-harness/attachment`, and the compatible inline form `{ type: 'image', mediaType, data }` with standard base64 bytes and no `data:` prefix. An attachment block is a message/request intermediate: `@new-harness/loop` resolves it through `ctx.attachments.read()` and hands adapters only the inline form. The `file` block is `{ type: 'file', attachment }` with a `FileAttachmentRef`; it never carries bytes — `buildRequest()` and the adapters both map it to the deterministic `[file <name|id>]` text. A string stays a string, so a text-only request keeps its exact wire bytes.

```text
import type { LlmContent } from './src/index.ts'

const content: LlmContent = [
  { type: 'text', text: 'What is in this picture?' },
  { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' },
  { type: 'file', attachment: notesRef }, // from ctx.attachments.putFile()
]

await ctx.llm.call({ route, messages: [{ role: 'user', content }] })
```

The registry checks the block structure only: the array must be non-empty, a `text` block needs a string `text`, a `reasoning` block is accepted only on `assistant` and needs a non-empty `text` plus, when present, a non-empty `signature`, an `image` block needs either a non-empty attachment reference or a non-empty `mediaType` plus non-empty base64 `data`, a `file` block needs a complete file reference (id, mediaType, size, sha256, name), and an unknown `type` is `LLM_INVALID_REQUEST`. Which role may carry an image and how the block reaches the wire belongs to the adapter: the OpenAI-compatible adapters turn user image blocks into `image_url` data URLs and Anthropic turns them into base64 `image` sources. `tool` and `assistant` messages keep their text-only wire shape: an image block there is mapped to the deterministic placeholder from `imagePlaceholderText()` — `[image <attachment id>]` for a reference, `[image <mediaType>]` for the compatible inline form — so base64 never reaches a role that cannot carry it and the image is not silently dropped. A user file block reaching an adapter directly is mapped to `filePlaceholderText()` — `[file <name>]`, falling back to `[file <id>]` — instead of erroring. An unresolved image attachment block on a `user` message reaching an adapter is still `INVALID_REQUEST`; `inlineImageData()` is the guard the adapters share.

### Build immutable messages

Plugins and SDKs that assemble a `ChatRequest` shape messages with the four exported constructors instead of plain object literals. Each validates the minimal message shape, deep-copies the content blocks and tool calls, and freezes the result, so later edits to the caller's arrays cannot change a request that is already built:

```text
import { assistantMessage, systemMessage, toolResultMessage, userMessage } from './src/index.ts'

const messages = [
  systemMessage('You are a concise assistant.'),
  userMessage('read package.json'),
  assistantMessage('', { toolCalls: [{ callId: 'c1', name: 'read', arguments: '{"path":"package.json"}' }] }),
  toolResultMessage('c1', '{ "name": "pkg" }', { name: 'read' }),
]
// every message, its content array, each content block, and every tool call is frozen
```

`systemMessage` and `userMessage` take only content; `assistantMessage` accepts `{ toolCalls? }`, and no other role can carry tool calls; `toolResultMessage(callId, content, { name? })` requires a non-empty `callId` and refuses an empty content block array. Content is a string or a non-empty block array, checked by the same block rules the request validator uses. Optional fields are omitted rather than set to `undefined`, so a constructor-built message has exactly the ordinary object shape an object literal would have. The constructors do no request-level validation: provider/model/messages combinations are still checked when `stream()` or `call()` receives the request.

### Stream and forward events

```text
const controller = new AbortController()
for await (const event of ctx.llm.stream(request, { signal: controller.signal })) {
  if (event.type === 'text-delta') process.stdout.write(event.text)
  else if (event.type === 'tool-call') console.log(event.callId, event.name, event.arguments)
  else if (event.type === 'image') save(event.mediaType, event.data) // base64 reply image
  else if (event.type === 'done') {
    console.log(event.finishReason, event.usage)
    if (event.reasoning !== undefined) saveReasoning(event.reasoning) // complete reasoning blocks
  }
  else console.log(event.type, event.code, event.message) // error | aborted
}
```

Besides text and tool calls, a provider stream may carry `{ type: 'image', mediaType, data }` events: an image the provider returned as part of its reply, with standard base64 bytes and no `data:` prefix. The OpenAI-compatible adapter emits one for an `image_url` content part whose URL is a base64 data URL (a remote URL is a `PROVIDER_ERROR`), and the Anthropic adapter emits one for a reply `image` block with a base64 source. The registry forwards these events unchanged; `@new-harness/loop` stores them through `ctx.attachments` and writes the references into `assistant/message.blocks`. `call()` aggregates only text and tool calls, so a caller that needs reply images must consume `stream()`.

A `done` event may also carry `reasoning`: the complete reasoning blocks the provider produced, in arrival order, each `{ type: 'reasoning', text, signature? }`. The Anthropic adapter attaches the blocks it accumulated from `thinking_delta` / `signature_delta`, with their signatures; the OpenAI-compatible adapters attach one block built from the stream's accumulated `reasoning_content`, without a signature. Reasoning is not a separate event: it travels on the terminal event, so a stream that fails before `done` carries no reasoning. `call()` ignores `done.reasoning`; consumers that need reasoning read the stream and persist the blocks themselves.

`stream()` yields the provider's events as it yields them, in order and as the same objects, and always ends with exactly one terminal event:

- `done` — the provider finished; it carries `finishReason` and optional `usage`.
- `error` — the provider failed; it carries a stable `code` (see the failure-code list below), a message, and optional `usage`.
- `aborted` — the call was cancelled, either because the caller's signal is aborted or because the provider threw an `AbortError`; the code is always `'ABORTED'`.

The registry fills in the ending when a provider does not supply one: a provider that ends cleanly without a terminal event gets a synthesized `{ type: 'error', code: 'PROVIDER_ERROR', message: 'provider stream ended without a terminal event' }`; a provider that throws `LlmProviderError` gets an `error` with that code; a provider that throws anything else gets `PROVIDER_ERROR`; a throw during an aborted signal gets `aborted`. A terminal event is forwarded as-is and stops the stream: whatever the provider emits after it is dropped, and the generator is closed. `call()` is the same stream aggregated — it returns on `done` and throws `LLM_PROVIDER_FAILED` with `failure: { code, message }` on `error` or `aborted`.

With a policy, a failed attempt whose events never reached the caller is retried or replaced by the next fallback target: its `error` is not forwarded, and only the final attempt's terminal event reaches the caller. Once an attempt has yielded an event, its failure is forwarded as-is and neither retried nor followed by a fallback — switching would splice two streams or duplicate output. An `aborted` outcome always ends the call immediately, with no retry and no fallback.

The abort signal is forwarded to the provider unchanged, and the registry itself never aborts.

### Refresh the model directory

A descriptor may carry `probeModels(input)`, which the provider package implements against its own endpoint. `refreshModels(provider, { signal? })` calls it with the provider's current configuration and writes the result into the cache:

```text
const live = await ctx.llm.refreshModels('deepseek')
// e.g. [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] — whatever the endpoint reports
const cached = ctx.llm.listModels('deepseek') // the same list, now visible everywhere
```

- An unregistered provider throws `LLM_NO_PROVIDER`.
- A provider whose descriptor has no `probeModels` throws `LLM_DISCOVERY_UNSUPPORTED`.
- A provider whose configuration is marked failed throws `LLM_PROVIDER_CONFIG` before probing.
- A probe that throws becomes `LLM_PROVIDER_FAILED` with the probe's failure code in `failure`; the previous list is kept and the message is recorded as `catalogError`.
- A probe result that fails the catalog structure rules becomes `LLM_PROVIDER_FAILED` with the same retention; nothing partial is accepted.
- An already-aborted `signal` rejects with `AbortError` before the probe runs, and an abort while probing does the same without touching the cache.

A successful refresh replaces the cached list and clears `catalogError`. A provider that has never been refreshed has an empty catalog, and that is not an error: nothing is mounted with a model list. The registry does not call `refreshModels()` on its own and does not merge discovery into anything — the result is the catalog.

Discovery and capability queries are two entries, not one pipeline: the cache is for display and lookup, while `prepareCall()` validates whatever the adapter's `resolveModel` hook returns. An adapter that wants discovered facts at call time must return them from that hook; the three built-in adapters declare no hook, so their call face passes controls through and provider configuration defaults apply.

### What the registry validates

Request validation happens at call time, synchronously, and always before the provider lookup. It catches caller typos only:

- `route.provider` and `route.model` must be non-empty after trimming.
- `messages` must be a non-empty array.
- Every message's `content` must be a string or a non-empty content block array: a `text` block needs a string `text`, a `reasoning` block is accepted only on `assistant` and needs a non-empty `text` plus, when present, a non-empty `signature`, an `image` block either a non-empty attachment reference or a non-empty `mediaType` plus non-empty base64 `data`, and an unknown block `type` is rejected.
- A `role: 'tool'` message must carry a non-empty `toolCallId`.
- `toolCalls` may appear only on `assistant` messages, must be an array, and each entry needs a non-empty `callId`, a non-empty `name`, and a string `arguments`.
- `maxTokens`, when present, must be a positive integer.
- `temperature`, when present, must be a finite number within `[0, 2]`.
- `reasoningEffort`, when present, must be a non-empty string; it is forwarded to the provider uninterpreted.
- `stop`, when present, must be a non-empty array whose entries are all non-empty strings; it is forwarded unread.

Nothing else is checked. Model names, context limits, tool schemas, and the JSON inside `arguments` are provider concerns and are passed through unread.

### Registration rules

- A provider is registered either by factory (`register`) or by descriptor plus builder (`mountProvider`); the most recent registration for an id wins. `has(route)` looks only at `route.provider`, never at `route.model`, and returns false while that provider's configuration is marked failed.
- The returned disposer removes exactly the registration it installed. Unregistering an already-replaced registration changes nothing, and calling it twice is a no-op.
- Registration goes through `ctx.effect()`, so a registration made on a child fiber disappears when that fiber is disposed.
- The factory is called once per attempt, receives the frozen `ModelRoute` of that attempt, and may keep connection state in its closure. Switching models under one provider needs no re-registration.
- `mountProvider()` with a descriptor but no `config` counts as configured, with an empty configuration. With an invalid `config` it does not throw: the provider is mounted but marked unusable, exactly as after a failed `configure()`.
- `register()` registers a provider with an empty configuration; `configure()` can add defaults and a `policy` afterwards, exactly as for a mounted provider.

### Replies and failures

`call()` joins every `text-delta` in arrival order into `text`, collects `tool-call` events in arrival order, and takes `finishReason` and optional `usage` from the `done` terminal event. `image` events are dropped by `call()`: `ChatReply` has no image field, so consumers that need reply pictures read the stream and persist the bytes themselves. `done.reasoning` is dropped as well: `ChatReply` has no reasoning field, so consumers that need reasoning read the stream and persist the blocks. An `error` terminal event rejects with `LLM_PROVIDER_FAILED` carrying `failure: { code, message }`; an `aborted` terminal event rejects the same way with `failure.code === 'ABORTED'`. Events already yielded before the terminal event were delivered and are not replayed. A registered provider whose configuration failed rejects with `LLM_PROVIDER_CONFIG` after the request is validated but before the provider is built. When the whole chain failed, the rejection message names the tried route chain and the last failure code — `llm call failed (tried deepseek/deepseek-chat → openai/gpt-4o): PROVIDER_ERROR: ...` — while `failure` stays the last failure's `{ code, message }`.

The failure codes a terminal `error` event can carry:

| `LlmFailureCode` | Meaning |
|---|---|
| `MISSING_CREDENTIAL` | the adapter found no API key |
| `AUTH` | the endpoint rejected the credential (401/403) |
| `RATE_LIMIT` | the endpoint is rate limiting (429) |
| `CONTEXT_WINDOW` | the request exceeds the model's context window |
| `INVALID_REQUEST` | the endpoint rejected the request shape |
| `PROVIDER_ERROR` | endpoint, network, protocol, or SSE failure |
| `ABORTED` | cancellation; only ever appears on an `aborted` event |

Adapters report these by throwing `LlmProviderError(code, message)`; a plain `Error` from a provider is mapped to `PROVIDER_ERROR`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the package realizes the behavior above; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

The package is a registry plus a marshal, not a client. `LlmRegistry` owns one map from `ProviderId` to a registration record and the operations around it: register, look up, describe the discovery cache, prepare a call, execute a call under policy. The provider contract is a single method, so an adapter can be twenty lines or wrap a vendor SDK, and this package never learns which. Two decisions keep the seam narrow: the request is copied and frozen before it leaves the registry, and every failure is normalized to one of six codes so callers never branch on provider-specific errors. The forwarding layer owns the ending: a stream that reaches the caller always ends with exactly one terminal event, whether the provider supplied one, failed, or was cancelled. The policy engine owns the attempts underneath that ending: a failed attempt the caller never saw can be retried or replaced by a fallback target, and only the final attempt's terminal event is forwarded. Model facts are split: the discovery cache serves display and lookup, while the adapter answers capability questions for the call face.

### Request path

```text
stream(request, { signal, onAttempt }):
  assertValidRequest(request)                    -> throw LLM_INVALID_REQUEST
  frozen = freezeData(copyData(request))
  primary = registrations[route.provider]        -> throw LLM_NO_PROVIDER
                                                 -> throw LLM_PROVIDER_CONFIG when configError is set
  return run(frozen, { signal, onAttempt })      -> policy engine; always exactly one terminal event

run(request):
  chain = [ { provider: route.provider, model: route.model },
            ...primary.policy.fallback.map(t => ({ provider: t.provider,
                                                   model: t.model ?? route.model })) ]
  attempt = 0; last = undefined
  for target of chain:
    registration = registrations[target.provider]   // missing / config-failed -> slot fails, continue
    tries = registration.policy.retry.attempts ?? 1
    for index in 1..tries:
      if aborted: yield aborted; return
      release = await gate.acquire(signal)         // per-attempt quota; queues when over limit
      try:
        provider = build(route)                    // build error -> outcome failed, no report
        attempt += 1
        outcome = yield* invoke(provider, request, route, signal)
        onAttempt(report(attempt, target, outcome)) // callback errors swallowed
      finally: release()
      completed -> yield done; return
      cancelled -> yield aborted; return
      failed:
        last = outcome.failure
        if outcome.visible: yield error; return    // no retry/fallback after output
        if !RETRYABLE(code) || index >= tries: break   // next chain target
        await backoff(...)                         // cancelled -> yield aborted; return
  yield error(last)                                // all slots failed
```

Validation runs first, so a malformed request reports `LLM_INVALID_REQUEST` even when no provider is registered. `stream()` performs validation and the primary-provider lookup in its own body, which is why those failures are thrown synchronously rather than on first iteration; once iteration starts, failures arrive as `error`/`aborted` events instead of exceptions. The chain is built from the primary provider's policy only: a fallback target's own `fallback` list is never walked.

### Catalog and configuration

```text
mountProvider(descriptor, build, config?):
  descriptorError(descriptor)                    -> throw LLM_INVALID_REQUEST
  record = normalize(descriptor) + EMPTY_CONFIG  -> configured, catalog = EMPTY

configure(provider, config):
  lookup                                          -> throw LLM_NO_PROVIDER
  catalog = EMPTY                                 // the endpoint may have moved
  configError(config)                            -> record.configError; keep the previous config
  else replace config, clear error, apply policy.limits to the provider's gate

refreshModels(provider, { signal? }):
  lookup                                          -> throw LLM_NO_PROVIDER
  descriptor.probeModels                          -> throw LLM_DISCOVERY_UNSUPPORTED
  configError set                                 -> throw LLM_PROVIDER_CONFIG
  probe({ route: { provider }, config })          -> keep catalog, set catalogError, throw LLM_PROVIDER_FAILED
  modelCatalogError(result, 'discovered models')  -> keep catalog, set catalogError, throw LLM_PROVIDER_FAILED
  else catalog = { models: frozen normalized result }   // clears catalogError

describe(registration):
  { id, label?, settingsKey?, defaultBaseURL?, baseURLEnv?, apiKeyEnv?, models, configured, error?, catalogError?, policy? }
```

`models` is the discovery cache and the display face: each registration holds exactly the last successful discovery result (empty until the first success), and only `refreshModels()` writes it. `listProviders()` reads registrations in map order, which is first-registration order; re-registering the same id replaces the record in place without moving it. `listModels()` without an argument concatenates every registration's cached catalog and keeps the first occurrence of each id. None of these functions copies keys, because no key is ever stored — only environment-variable names. The call face does not read this catalog; it asks the adapter's `resolveModel` hook, passing the current configuration.

### Copy and freeze

`copyData()` rebuilds arrays and plain-object values recursively; a `Date`, a `Map`, a `Set`, a `Buffer`, or a class instance is rejected with `LLM_INVALID_REQUEST` and the path that reached it, instead of being flattened to `{}`. `freezeData()` then freezes every object it reaches, top-down. The provider therefore receives a structure it cannot mutate, sharing nothing with the caller's objects: assigning to `request.messages[0].content` throws, and the caller's array is unaffected in any case. The cost is a second copy of the request per call, which is deliberate — a provider must not be able to rewrite what the caller thinks it sent.

The message constructors in `src/message.ts` reuse exactly these two functions: they validate the role-fixed minimal shape, copy the content (string or block array) and the tool calls, then freeze the message they return. A caller that keeps building messages from object literals is unaffected — the constructors produce the same ordinary shape with optional fields omitted.

### Call preparation

```text
prepareCall(route, controls?): Promise
  assertValidControls(controls)                  -> throw LLM_INVALID_CALL_CONFIG
  model = await descriptor.resolveModel({ model: route.model, config })
                                                 // no hook, or undefined -> treated as unlisted
  defaults = registered provider configuration
  reasoningEffort = controls.reasoningEffort ?? defaults.reasoningEffort
  temperature     = controls.temperature     ?? defaults.temperature
  maxTokens       = controls.maxTokens       ?? defaults.maxTokens
  stop            = controls.stop frozen copy   // no provider/model default layer
  if model === undefined: return frozen { route, reasoningEffort?, maxTokens?, temperature?, stop? }  (no model-level check)
  if model.reasoningEfforts declares ids and reasoningEffort is given:
    must be one of them                           -> throw LLM_INVALID_CALL_CONFIG
  if model.maxOutputTokens:
    maxTokens = maxTokens ?? model.maxOutputTokens
    reject maxTokens > model.maxOutputTokens -> throw LLM_INVALID_CALL_CONFIG
  return Object.freeze({ route, model, reasoningEffort?, maxTokens?, temperature?, stop? })
```

`prepareCall()` is a pure read: it builds a new frozen object and never writes to the caller's `route` or `controls`. The capability source is the adapter's `resolveModel` hook, not the registry's discovery cache; the hook receives the model id and the currently effective configuration. The registry validates the returned structure with the same catalog rules, requires the returned `id` to equal `route.model`, and normalizes/freezes the result. A hook that throws an `LlmProviderError` becomes `LLM_PROVIDER_FAILED` with that failure code in `failure`; any other throw becomes `LLM_PROVIDER_FAILED` too, and an invalid shape is rejected rather than treated as “unlisted”. The returned route and `stop` array are fresh frozen copies, so a caller can spread the prepared values into a `ChatRequest` without sharing mutable state.

### Aggregation

```text
call(request, { signal, onAttempt }):
  frozen = prepareRequest(request)               // same validation/freeze/lookup as stream()
  trace = { tried: [], attempts: 0 }
  parts = [], toolCalls = [], finishReason = undefined, usage = undefined
  for await (event of run(frozen, { signal, onAttempt }, trace)):
    'text-delta' -> parts.push(event.text)
    'tool-call'  -> toolCalls.push({ callId, name, arguments })
    'done'       -> finishReason = event.finishReason; usage = event.usage  // event.reasoning ignored
    'error'      -> throw LLM_PROVIDER_FAILED('llm call failed (tried <chain>): <code>: <message>', { code, message })
    'aborted'    -> throw LLM_PROVIDER_FAILED('llm call cancelled (tried <chain>): <code>: <message>', { code, message })
  return { text: parts.join(''), toolCalls, finishReason, usage? }
```

`call()` validates and freezes its request the same way `stream()` does, then folds the same policy-driven stream; it has no retry logic of its own. Text is concatenated with no separator, tool calls are kept in arrival order, and `usage` is omitted from the reply when the final `done` event carried none. The terminal guarantee means the fold cannot end without a `done` or a throw. The `trace` collected during `run()` is what makes the failure message name the tried route chain; `failure` still carries the last failure's code and message. Reasoning blocks on the `done` event are not folded: the reply shape stays exactly text, tool calls, finish reason, and optional usage.

### Attempt execution and termination

```text
invoke(provider, request, route, signal):
  startedAt = now()
  firstTokenMs = undefined
  timing() = { durationMs: max(0, round(now() - startedAt)), firstTokenMs? }
  visible = false
  try:
    for await (event of provider.stream(request, signal)):
      done    -> return { outcome: 'completed', terminal: event, visible, timing: timing() }
      error   -> return { outcome: 'failed', failure: { code, message }, terminal: event, visible, timing: timing() }
      aborted -> return { outcome: 'cancelled', terminal: event, visible, timing: timing() }
      firstTokenMs ??= max(0, round(now() - startedAt))
      visible = true
      yield event
  catch error:
    event = failureEvent(route, error, signal)   // aborted when the signal is aborted or AbortError
    if aborted: return { outcome: 'cancelled', terminal: event, visible, timing: timing() }
    return { outcome: 'failed', failure: event, terminal: event, visible, timing: timing(),
             retryAfterMs? from a thrown LlmProviderError }
  return { outcome: 'failed', code: 'PROVIDER_ERROR',
           message: 'provider stream ended without a terminal event', visible, timing: timing() }
```

`failureEvent()` checks cancellation first (`signal.aborted` or an `AbortError`), then `LlmProviderError` (its own code and message), then everything else (`PROVIDER_ERROR` with `provider "<id>" failed: <detail>`).

Timing is part of the attempt outcome, not of the report alone: `invoke()` reads the start once when the attempt begins, takes the first difference when the first non-terminal event is received (before it is yielded), and takes the final difference when the terminal event arrives. An attempt whose provider throws or ends without a terminal event still gets a `durationMs`, and an attempt with no event at all gets only that. A provider that is built and never called produces no outcome and therefore no report. `attemptReport()` copies the timing into the frozen report; the registry's `now()` seam is the only clock, so tests substitute it instead of sleeping.

The terminal event is returned rather than yielded, which is what makes retry safe: the policy engine can drop a failed attempt's terminal event and try again while the caller has seen nothing. `visible` records whether any non-terminal event reached the caller; a visible failure is forwarded immediately and never retried or followed by a fallback. Once the engine forwards a terminal event the provider generator is closed; an exception thrown by that close is swallowed rather than turned into a second terminal event.

`backoff()` computes `min(baseDelayMs * 2^(index-1), maxDelayMs)` — default `baseDelayMs` is 250, no cap when `maxDelayMs` is absent — and takes the larger value against `retryAfterMs` for a `RATE_LIMIT` failure. It cancels through the caller's signal, so a cancelled wait yields an `aborted` terminal event instead of another attempt.

`AttemptGate` is one per `ProviderId` registration and shared by every call to that provider. `acquire(signal)` gives an attempt a permit or queues it FIFO; `release()` returns the permit and pumps the queue. Concurrency is checked before the sliding window, and the window is driven by an injectable clock, so the whole mechanism is testable without real 60-second waits.

### Discovery cache

```text
refreshModels(provider, { signal? }):
  registration                                   -> throw LLM_NO_PROVIDER
  descriptor.probeModels                         -> throw LLM_DISCOVERY_UNSUPPORTED
  registration.configError                       -> throw LLM_PROVIDER_CONFIG
  signal already aborted                         -> throw AbortError
  probe({ route: { provider }, config })         -> keep models, set catalogError, throw LLM_PROVIDER_FAILED (failure = probe code)
  modelCatalogError(result, 'discovered models') -> keep models, set catalogError, throw LLM_PROVIDER_FAILED
  aborted while probing                          -> throw AbortError, cache untouched
  models = Object.freeze(result.map(normalizeModel)); clear catalogError
  return models
```

The probe input has no model: discovery asks which models exist, not about one of them. The registry does not call the probe on its own, does not merge the result into anything else, and does not validate vendor facts beyond the structural rules. A failed refresh is the only writer of `catalogError`, and it never shortens the previous list.

### Error codes

| Code | Thrown when | Message |
|---|---|---|
| `LLM_INVALID_REQUEST` | the request fails the minimal contract, or a descriptor fails its structural rules | `invalid chat request: <the failing rule>`, or `invalid provider descriptor: <the failing field>` |
| `LLM_INVALID_CALL_CONFIG` | call controls fail validation, a reasoning effort is not in the adapter's capability answer, or `maxTokens` exceeds its `maxOutputTokens` | `invalid call config: <the failing field or limit>` |
| `LLM_NO_PROVIDER` | no registration exists for `route.provider`, or `refreshModels()` names an unknown provider | `no llm provider registered for "<provider>"` |
| `LLM_PROVIDER_CONFIG` | the provider is registered but its configuration is marked failed, including an invalid `policy` | `provider "<provider>" is not configured: <recorded error>` |
| `LLM_PROVIDER_FAILED` | every attempt in the chain failed, a discovery/capability lookup failed, or `call()` saw a final `error`/`aborted` terminal event | for a call: `llm call failed (tried <routes>): <code>: <message>`, or the terminal event's message |
| `LLM_DISCOVERY_UNSUPPORTED` | the provider's descriptor has no `probeModels` | `provider "<provider>" does not support model discovery` |

Every rejection from the public surface is an `LlmError` carrying one of these six codes, and each code names the exact failing field in its message. When the error came from a terminal event or a probe, `LlmError.failure` carries the stable `LlmFailureCode` and message, so a caller never has to parse text.

### Invariants

- Request validation and provider lookup are synchronous; an invalid request never reaches a provider. `prepareCall()` is async because it awaits the adapter's `resolveModel` hook.
- A provider receives a deep copy that is frozen at every level; it cannot mutate caller data. A fallback target sees the same frozen messages with only the route replaced by its own `{ provider, model }`.
- One provider `stream()` per attempt, one attempt report per real provider call; a logical call is at most one attempt per target while retries remain.
- Attempt reports carry integer timings read from the registry's injectable `now()`: `durationMs` on every reported attempt, `firstTokenMs` only when the attempt received at least one non-terminal event.
- Every logical call spends quota per attempt on the provider that attempt targets, and the quota is shared by every call to that provider.
- A failed retryable attempt is retried only while it has forwarded no event; a visible failure, a non-retryable failure, or an aborted outcome ends the attempt sequence at that point.
- Only the final attempt of a logical call emits the terminal event: retried or replaced attempts never leak their `error` event to the caller.
- The abort signal cancels a queued attempt, a backoff wait, and an in-flight provider call; an `aborted` outcome never retries and never falls back.
- Stream events from the winning attempt are forwarded as the same objects, in the provider's order, with nothing inserted, merged, or dropped — until the terminal event, after which nothing is forwarded.
- Every forwarded stream ends with exactly one terminal event: the provider's own, or one the registry synthesized from a throw, a missing ending, or an abort.
- A terminal event is never duplicated: a provider that emits two terminals only has the first forwarded.
- Registration identity is per call: unregistering an older registration cannot remove a newer one.
- The discovery cache is metadata only: it feeds `listModels()`/`resolveModel()`, an id absent from it can still be called, and a provider that was never refreshed contributes an empty list. The call face asks the adapter's `resolveModel` hook and never reads that cache.
- A failed `configure()` leaves the previous configuration in place and only marks the provider unavailable; every `configure()` call clears that provider's discovery cache first.
- `prepareCall()` treats a missing hook or an undefined answer as “unlisted”, but a throwing hook or an invalid/mismatched capability is a provider failure, not an unlisted model.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `LlmRegistry`: registration, `mountProvider`, `configure`, `listProviders`, `listModels`, `resolveModel` (cache lookup), `refreshModels` (the only catalog writer), `prepareCall`, `has`, `stream`, `streamResolved`, `call`, the orchestration (`run`, `invoke`, `backoff`, `notify`) including attempt timing through `now()`, the injectable `now`/`wait` seams, the `ctx.llm` augmentation, default export |
| [`src/validate.ts`](src/validate.ts) | Shared predicates: `invalid` (`LLM_INVALID_REQUEST`), `isNonEmptyString`, `isStopList` |
| [`src/content.ts`](src/content.ts) | Message content shapes: `isAttachmentRef`, `isFileAttachmentRef`, `assertValidContent`, `inlineImageData`, `imagePlaceholderText`, `filePlaceholderText` |
| [`src/message.ts`](src/message.ts) | Immutable message constructors: `systemMessage`, `userMessage`, `assistantMessage`, `toolResultMessage` |
| [`src/request.ts`](src/request.ts) | `ChatRequest` copy/freeze and validation: `copyData`, `freezeData`, `assertValidRequest`, `assertValidControls` |
| [`src/failure.ts`](src/failure.ts) | Provider-failure translation: `providerFailure`, `isAbort`, `failureEvent`, `MISSING_TERMINAL`, `abortedEvent` |
| [`src/policy.ts`](src/policy.ts) | Retry/fallback/rate-limit machinery: `chainOf`, `attemptReport`, `AttemptTiming`, `AttemptOutcome`, `AttemptGate`, `backoffDelayMs`, `abortError`, `throwIfAborted`, the retry constants |
| [`src/catalog.ts`](src/catalog.ts) | Discovery cache: `ProviderCatalog`, `EMPTY_CATALOG`, `normalizeModel`, `modelCatalogError` |
| [`src/provider.ts`](src/provider.ts) | Provider records and config validation: `EMPTY_CONFIG`, `ProviderDescriptor`, `ProviderRegistration`, `normalizeConfig`, `normalizeDescriptor`, `descriptorError`, `configError` |
| [`src/prepare.ts`](src/prepare.ts) | `prepareCallConfig`: adapter capability lookup and the controls/config/model merge order |
| [`src/types.ts`](src/types.ts) | `ProviderId`, `ModelRoute`, `LlmRole`, `TextBlock`, `InlineImageBlock`, `AttachmentImageBlock`, `ImageBlock`, `FileBlock`, `ContentBlock`, `LlmContent`, `LlmMessage`, `ToolSchema`, `LlmUsage`, `ChatRequest`, `FinishReason`, `ToolCall`, `LlmAttemptReport`, `LlmCallOptions`, `LlmFailureCode`, `LlmProviderFailureCode`, `StreamEvent`, `ChatReply`, `LlmProvider`, `ProviderFactory`, `LlmInputModality`, `LlmSystemPromptUpdate`, `LlmReasoningEffort`, `LlmModelInfo`, `LlmProbeRoute`, `LlmModelProbeInput`, `LlmModelProbe`, `LlmModelResolveInput`, `LlmModelResolver`, `LlmRetryPolicy`, `LlmFallbackTarget`, `LlmLimitPolicy`, `LlmProviderPolicy`, `LlmProviderDescriptor`, `LlmProviderConfig`, `LlmProviderInfo`, `LlmCallControls`, `LlmPreparedCall`, `LlmProviderCreateInput`, `LlmProviderBuilder`, `LlmErrorCode`, `LlmProviderError`, `LlmError` |
| [`tests/llm.spec.ts`](tests/llm.spec.ts) | The forty-four contract tests, all against scripted providers; the policy and timing cases use a fake-clock registry subclass instead of real waits |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The package-level contract is enough for most callers; read these when you need the mechanics underneath it.

- [`src/types.ts`](src/types.ts) — every shape in the layer and no behavior; the comments explain why `model` is opaque to the registry, why a catalog entry carries structure without vendor values, why the capability hook takes the model plus the current config, and why discovery input has no model.
- [`tests/llm.spec.ts`](tests/llm.spec.ts) — forty-four contracts against scripted providers: registration, descriptor mounting, discovery caching and failure retention, configuration diagnostics, call preparation through the adapter capability hook, validation including content blocks, terminal-event guarantees, failure-code mapping, passthrough, aggregation, freezing, cancellation, fiber-scoped registration, refresh cancellation, retry classification and backoff, fallback chains, per-attempt rate limits, attempt reports and their timings, immutable message constructors, resolved-stream forwarding, and policy configuration validation.
- [`src/message.ts`](src/message.ts) — the four constructors and the single shared shape check they rely on: which fields each role may carry, and why freezing at construction is cheaper than trusting callers.
- [`../../llm/deepseek/src/index.ts`](../../llm/deepseek/src/index.ts) — a provider that fills this contract against a real HTTP API, with an injected `fetch` so it stays testable.

-----

<a id="model-experience"></a>
## Model Experience

This package is on the path of every model request, but it formats nothing. What the model sees is whatever a provider adapter makes of the request; the registry's only guarantee is that the request arrives complete and unchanged.

### What the model sees

The messages the caller built, in caller order, with `role`, `content`, `toolCallId`, `name`, and `toolCalls` intact; the `tools` list when given, with each `parameters` object passed through unread; `maxTokens`, `temperature`, `reasoningEffort`, and `stop` when given; and `route.model` as the model name. The registry adds no system prompt, no message, no tool, and no metadata, and it removes nothing: no trimming, no reordering, no deduplication, no history rewriting. `reasoningEffort` is opaque here — the catalog may gate it, but its meaning belongs to the provider; `stop` is likewise forwarded unread and unscored.

### Token effect

None. The package does not count, estimate, truncate, or cap tokens; `maxTokens` travels as given, and `usage` in a reply is whatever the provider reported. Image bytes are not counted or estimated either — visual tokens are the provider's accounting, and `prepareCall()` can materialize `maxTokens` but only into its own returned object — nothing is injected into the prompt, so the registry adds zero tokens by itself.

### KV Cache effect

None of its own. No cache state is kept between calls, and the messages array is copied, frozen, and forwarded without rewriting, so a provider that caches prompt prefixes sees a content-stable prefix as long as the caller's messages are unchanged. Cache hits, misses, and expiry belong to the provider.

<a id="known-limitations"></a>
## Known Limitations

These are current constraints of the contract, not a task backlog.

- **Retries stop at the first visible event.** An attempt that has already yielded text or a tool call is never retried or followed by a fallback target; only failures before the first event can switch. Preserving one logical stream is the reason, not a retry budget.
- **The fallback chain is declared by the primary provider only.** Only `route.provider`'s policy is read; a fallback target's own `fallback` list is never walked, so the chain has exactly one level.
- **Retry-After is only honored from a thrown `LlmProviderError`.** The field lives on the error class, not on `StreamEvent`, so a provider that emits an `error` event with `RATE_LIMIT` waits only the exponential backoff.
- **No jitter.** Backoff is deterministic; concurrent callers that failed together retry together.
- **Rate-limit state is in memory and per registry.** `concurrency` and the sliding window reset on restart and are not shared across processes or registry instances.
- **A failed provider build is not an attempt report.** A builder or factory that throws fails the chain slot, consumes that target's retry budget, and continues; because no provider call happened, `onAttempt` sees nothing for it.
- **Attempt timing includes consumer time.** `durationMs` runs from the start of the attempt to the terminal event, and the attempt generator is paused while the caller handles each forwarded event; a slow consumer inflates the measured duration, and `firstTokenMs` is the time of the first forwarded event, not of the provider's first byte.
- **A mid-stream failure loses the aggregate.** `call()` rejects and the partial text is gone; use `stream()` when partial output matters.
- **One registration slot per provider.** The latest registration wins; there is no priority list and no multi-provider routing.
- **`has()` ignores the model.** A registered provider answers `has()` for every model name, including ones it would reject.
- **The discovery cache is not a whitelist.** A model that is absent from `models` is still forwarded to the provider unchanged; its call-time treatment depends on the adapter's `resolveModel` hook, and `resolveModel()` returns `undefined` for it.
- **A configuration failure is provider-level.** One bad `configure()` makes the whole provider unavailable (`has()` false, `stream()` throws `LLM_PROVIDER_CONFIG`); there is no per-model disabling and no degraded path.
- **No key storage or discovery.** Descriptors and configurations carry environment-variable names, never values, and the registry never reads the environment itself.
- **The directory is only as good as the endpoint.** A provider whose endpoint reports no model list, or a provider that has not been refreshed yet, has an empty catalog; emptiness is not an error and there is no fallback list.
- **Refresh is caller-driven.** `refreshModels()` is the only writer, and the registry never calls it on its own: stale caches stay stale until someone refreshes, and `configure()` empties the cache instead of refilling it.
- **A failed refresh is not a failed call.** The previous list survives, `catalogError` records the reason, and `prepareCall()`/`stream()` are unaffected.
- **Discovery does not feed the call face.** An adapter that wants discovered facts at call time must return them from its `resolveModel` hook; the registry never turns a cached entry into a capability answer.
- **The built-in adapters declare no vendor capability facts.** DeepSeek, OpenAI-compatible, and Anthropic mount without a `resolveModel` hook, so `prepareCall()` passes controls through and applies provider configuration defaults; `maxOutputTokens` caps and `reasoningEfforts` validation only exist for adapters that add a hook.
- **The registry validates discovery and capability structure, not vendor facts.** A result that passes the catalog rules is returned as given; a result with a non-string id or a bad optional field is rejected wholesale.
- **No default invention.** Missing `contextWindow`, `maxOutputTokens`, or `reasoningEfforts` stay absent; `prepareCall()` leaves those values `undefined` instead of guessing.
- **`prepareCall()` does not mutate requests.** It returns values; putting them into a `ChatRequest` is the caller's spread.
- **Image bytes are resolved outside this package.** `ImageBlock` may carry an attachment reference, but adapters only accept the inline form; resolving references through `ctx.attachments.read()` is `@new-harness/loop`'s job. The per-request image budgets (token-first, byte fallback) and image offload belong to `@new-harness/loop` too, not to this package.
- **File blocks never become bytes.** `FileBlock` only carries a reference; the loop and the adapters map it to `[file <name|id>]` text. This package does not read, chunk, or upload file bytes, and it does not extract text from documents.
- **Reply images are stream-only.** `StreamEvent` can carry `image` events, but `ChatReply` has no image field and `call()` ignores them. Saving, addressing, and replaying reply images belongs to `@new-harness/loop` (through `ctx.attachments`). Non-base64 image sources from a provider are a `PROVIDER_ERROR`, not silently dropped.
- **Reasoning travels only on the terminal event.** A stream that fails before `done` carries no reasoning, and `ChatReply` has no reasoning field, so `call()` drops `done.reasoning`. Replaying assistant reasoning back to a provider is adapter-owned: Anthropic sends only signed blocks and only while the current request enables thinking, and the OpenAI-compatible adapters never send reasoning back.
- **Images are only transmitted on user messages.** The adapters send a user `image` block natively; on `system`, `assistant`, or `tool` they substitute `imagePlaceholderText()` (`[image <id>]` / `[image <mediaType>]`) instead of sending base64. Images are never silently dropped.
- **Compaction budgets count text only.** The shared compaction packages measure text characters; image bytes do not count toward their budgets and are never truncated.
- **Request data must be plain JSON.** `Date`, `Map`, `Set`, `Buffer`, and class instances are rejected with `LLM_INVALID_REQUEST` naming the offending path; they are never silently converted, so the caller must serialize such values before building the request.
- **No cancellation of its own.** The signal is forwarded untouched; the registry neither aborts nor translates it, but it does use it to stop retries, fallback switching, backoff waits, and queued attempts, and a provider that stops because of it produces an `aborted` terminal event.
- **No usage accounting across attempts.** `usage` is copied from the winning attempt's terminal event when present; usage spent by failed or retried attempts is not summed into the reply — `onAttempt` reports it per attempt instead.
- **No tool execution.** `toolCalls` are data; running them belongs to a tool executor.
- **A missing ending is synthesized, not repaired.** `stream()` guarantees a terminal event by appending a `PROVIDER_ERROR`; it cannot make a broken provider succeed.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- `npm run check` — TypeScript plus the export JSDoc gate (and the client workspace check); `LlmRegistry`, `LlmError`, `LlmProviderError`, every exported type, and the four message constructors carry JSDoc with `@param`/`@returns`, and every public method documents each parameter and its return value.
- `npm test` — node:test contracts under `packages/**/tests/*.spec.ts`; this package's forty-five use scripted providers only, so no test needs a key or a network. The policy and timing cases subclass `LlmRegistry` to inject a fake clock and a recording `wait`, so no test sleeps for a real backoff, a 60-second window, or a timing measurement.
- `package.json` exports only `.` → `src/index.ts`; `cordis` is the only peer dependency, and the package imports nothing else.
- Validation is deliberately conservative: it names the exact failing field and stops there, because a registry that guessed at model semantics would have to be updated with every provider. The discovery cache follows the same rule — structure is checked, vendor facts are not invented; the call face asks the adapter for the exact model instead of reading the cache. Policy validation is structural too: counts, delays, ids, and limits only.
- The six error codes keep failures distinguishable: a request typo is `LLM_INVALID_REQUEST`, a bad control/config/policy value is the matching config code, a usable-looking but unconfigured provider is `LLM_PROVIDER_CONFIG`, and a provider with no probe is `LLM_DISCOVERY_UNSUPPORTED` rather than a generic failure.
- Termination and policy live in one place — `run()` decides attempts and `invoke()` owns one attempt — so adapters can keep throwing `LlmProviderError` and still give every caller the same one-terminal-event contract; the loop and any UI can switch on `event.type` and never need a try/catch around iteration. The protected `now()`/`wait()` seams exist so tests can drive the rate window and backoff without real time; they are not part of the caller contract; the same seam feeds `firstTokenMs`/`durationMs` in attempt reports.

The exchange rate here is breadth for depth: one provider method, six error codes, one frozen request shape, and a catalog of declared facts buy every adapter in the repository the same caller contract.

</details>



