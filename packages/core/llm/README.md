---
description: "The `LlmRegistry` service behind `ctx.llm`: provider registration by route, a static model catalog merged with per-provider configuration, call-parameter validation, minimal request validation, deep-frozen requests, passthrough streaming, reply aggregation, and the five `LLM_*` error codes."
kind: "package-reference"
---

# @new-harness/llm

English | [中文](README.zh.md)

## Summary

`@new-harness/llm` provides `ctx.llm` — an `LlmRegistry` service that owns a provider registry, validates a `ChatRequest` against a minimal contract, deep-copies and freezes it, builds a provider for `route.provider`, and then either forwards that provider's `StreamEvent` stream untouched or aggregates it into a `ChatReply`. It holds no model connection and performs no HTTP: providers are registered from outside and keep their connection details in their own closures. A provider can also be mounted from a static descriptor — identity, environment-variable names, and a model catalog — with an optional configuration overlay; the merged catalog is readable through `listProviders()`, `listModels()`, and `resolveModel()`, and `prepareCall()` validates or materializes call controls (`reasoningEffort`, `maxTokens`) against it without inventing defaults. Mount it when a loop, a tool executor, or a UI needs one provider-neutral way to call a model. Mounting the service starts nothing; until a provider is registered, `stream()` throws `LLM_NO_PROVIDER` and `call()` rejects with it.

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

When a provider also has a static identity and a model catalog, mount it with `mountProvider(descriptor, build, config?)`. The descriptor is validated synchronously; an invalid one throws `LLM_INVALID_REQUEST` naming the exact field. The builder is called once per `stream()`/`call()` with the frozen route and the currently effective configuration.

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
    models: [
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

The catalog lists structure only: every number, effort, and modality is whatever the declaring side put there. The registry never guesses a `contextWindow`, a `maxOutputTokens`, or a default effort, and a descriptor without `models` simply has an empty catalog.

### Inspect and configure providers

`listProviders()` returns one view per registered provider in first-registration order, with the descriptor fields, the merged catalog, and the configuration state. `listModels(provider?)` returns one provider's merged catalog, or every catalog concatenated with duplicate ids kept only on first occurrence. `resolveModel(route)` looks one model up by id and returns `undefined` when the provider or the id is unknown — the catalog is metadata, not a whitelist. No view ever contains a key, only the environment-variable names that can hold one.

```text
ctx.llm.configure('stub', {
  baseURL: 'https://proxy.stub.test/v2',
  apiKeyEnv: 'STUB_PROXY_KEY',
  models: [{ id: 'stub-2', maxOutputTokens: 1024 }],
})

const providers = ctx.llm.listProviders() // [{ id, label, ..., models, configured, error? }]
const models = ctx.llm.listModels('stub')  // descriptor catalog + config overrides, by id
const model = ctx.llm.resolveModel({ provider: 'stub', model: 'stub-1' })
```

A configuration is validated without throwing: `baseURL` must be a non-empty `http://` or `https://` URL, `apiKeyEnv` a non-empty string, and `models` follows the descriptor catalog rules. When it fails, the provider's view gets `configured: false` and an `error` naming the field; the previous good configuration is left untouched, other providers keep working, and calling that provider throws `LLM_PROVIDER_CONFIG`. Configuring an unregistered provider throws `LLM_NO_PROVIDER`. A valid configuration replaces the previous one, clears the error, and re-merges its `models` over the descriptor catalog — same id overrides, new id appends.

### Prepare call controls

`prepareCall(route, controls?)` validates the controls and returns `{ route, model?, reasoningEffort?, maxTokens? }`, frozen, ready to spread into a request. It never mutates a request and never calls a provider.

```text
const prepared = ctx.llm.prepareCall(
  { provider: 'stub', model: 'stub-1' },
  { reasoningEffort: 'high', maxTokens: 64 },
)
// { route: { provider: 'stub', model: 'stub-1' }, model: {...}, reasoningEffort: 'high', maxTokens: 64 }

const request = {
  ...chatRequest,
  route: prepared.route,
  ...(prepared.reasoningEffort === undefined ? {} : { reasoningEffort: prepared.reasoningEffort }),
  ...(prepared.maxTokens === undefined ? {} : { maxTokens: prepared.maxTokens }),
}
```

The controls themselves are checked first — a given `reasoningEffort` must be non-empty, a given `maxTokens` a positive integer, otherwise `LLM_INVALID_CALL_CONFIG`. When the model is not in the catalog, the controls come back unchanged and no model-level check runs: an unlisted id is still callable. When the model is listed, a declared `reasoningEfforts` list must contain the requested id (its ids are named in the error otherwise), a declared `maxOutputTokens` becomes the `maxTokens` default and rejects a larger explicit value, and anything not declared stays `undefined` rather than being guessed.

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

### Stream and forward events

```text
const controller = new AbortController()
for await (const event of ctx.llm.stream(request, { signal: controller.signal })) {
  if (event.type === 'text-delta') process.stdout.write(event.text)
  else if (event.type === 'tool-call') console.log(event.callId, event.name, event.arguments)
  else console.log(event.finishReason, event.usage)
}
```

`stream()` yields the provider's events as it yields them, in order and as the same objects; `call()` is the same stream aggregated. The abort signal is forwarded to the provider unchanged, and the registry itself never aborts.

### What the registry validates

Request validation happens at call time, synchronously, and always before the provider lookup. It catches caller typos only:

- `route.provider` and `route.model` must be non-empty after trimming.
- `messages` must be a non-empty array.
- A `role: 'tool'` message must carry a non-empty `toolCallId`.
- `toolCalls` may appear only on `assistant` messages, must be an array, and each entry needs a non-empty `callId`, a non-empty `name`, and a string `arguments`.
- `maxTokens`, when present, must be a positive integer.
- `temperature`, when present, must be a finite number within `[0, 2]`.
- `reasoningEffort`, when present, must be a non-empty string; it is forwarded to the provider uninterpreted.

Nothing else is checked. Model names, context limits, tool schemas, and the JSON inside `arguments` are provider concerns and are passed through unread.

### Registration rules

- A provider is registered either by factory (`register`) or by descriptor plus builder (`mountProvider`); the most recent registration for an id wins. `has(route)` looks only at `route.provider`, never at `route.model`, and returns false while that provider's configuration is marked failed.
- The returned disposer removes exactly the registration it installed. Unregistering an already-replaced registration changes nothing, and calling it twice is a no-op.
- Registration goes through `ctx.effect()`, so a registration made on a child fiber disappears when that fiber is disposed.
- The factory is called once per `stream()`/`call()`, receives the frozen `ModelRoute`, and may keep connection state in its closure. Switching models under one provider needs no re-registration.
- `mountProvider()` with a descriptor but no `config` counts as configured, with an empty configuration. With an invalid `config` it does not throw: the provider is mounted but marked unusable, exactly as after a failed `configure()`.

### Replies and failures

`call()` joins every `text-delta` in arrival order into `text`, collects `tool-call` events in arrival order, and takes `finishReason` and optional `usage` from the single `done` event. A stream that ends without `done` rejects with `LLM_PROVIDER_FAILED`. Provider errors — thrown by the factory or mid-iteration — become `LLM_PROVIDER_FAILED` with the original text appended; events already yielded before the failure were delivered and are not replayed. A registered provider whose configuration failed rejects with `LLM_PROVIDER_CONFIG` before the builder is reached.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the package realizes the behavior above; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

The package is a registry plus a marshal, not a client. `LlmRegistry` owns one map from `ProviderId` to a registration record and four operations: register, look up, describe catalog, forward. The provider contract is a single method, so an adapter can be twenty lines or wrap a vendor SDK, and this package never learns which. Two decisions keep the seam narrow: the request is copied and frozen before it leaves the registry, and every failure is normalized to one of five codes so callers never branch on provider-specific errors.

### Request path

```text
stream(request, { signal }):
  assertValidRequest(request)                    -> throw LLM_INVALID_REQUEST
  frozen = freezeData(copyData(request))
  registration = registrations[route.provider]   -> throw LLM_NO_PROVIDER
                                                 -> throw LLM_PROVIDER_CONFIG when configError is set
  provider = registration.builder({ route, config })
             ?? registration.factory(frozen.route)
                                                 -> wrap builder/factory errors as LLM_PROVIDER_FAILED
  return forward(provider, frozen, signal)       -> wrap iteration errors as LLM_PROVIDER_FAILED
```

Validation runs first, so a malformed request reports `LLM_INVALID_REQUEST` even when no provider is registered. `stream()` performs validation and the provider construction in its own body, which is why both failures are thrown synchronously rather than on first iteration.

### Catalog and configuration

```text
mountProvider(descriptor, build, config?):
  descriptorError(descriptor)                    -> throw LLM_INVALID_REQUEST
  record = normalize(descriptor) + EMPTY_CONFIG  -> configured
  if config: configError(config)                 -> record.configError, not configured
             else config = normalize(config); models = merge(descriptor.models, config.models)

configure(provider, config):
  lookup                                          -> throw LLM_NO_PROVIDER
  configError(config)                            -> record.configError; keep the previous config
  else replace config, clear error, re-merge models

describe(registration):
  { id, label?, settingsKey?, defaultBaseURL?, baseURLEnv?, apiKeyEnv?, models, configured, error? }
```

The catalog is pure metadata: a registration stores the normalized descriptor directory and merges the configuration directory over it by id (same id replaces the whole entry, a new id appends). `listProviders()` reads registrations in map order, which is first-registration order; re-registering the same id replaces the record in place without moving it. `listModels()` without an argument concatenates every registration's catalog and keeps the first occurrence of each id. None of these functions copies keys, because no key is ever stored — only environment-variable names.

### Copy and freeze

`copyData()` rebuilds arrays and plain-object values recursively; a `Date`, a `Map`, a `Set`, a `Buffer`, or a class instance is rejected with `LLM_INVALID_REQUEST` and the path that reached it, instead of being flattened to `{}`. `freezeData()` then freezes every object it reaches, top-down. The provider therefore receives a structure it cannot mutate, sharing nothing with the caller's objects: assigning to `request.messages[0].content` throws, and the caller's array is unaffected in any case. The cost is a second copy of the request per call, which is deliberate — a provider must not be able to rewrite what the caller thinks it sent.

### Call preparation

```text
prepareCall(route, controls?):
  assertValidControls(controls)                  -> throw LLM_INVALID_CALL_CONFIG
  model = resolveModel(route)
  if model === undefined: return frozen { route, ...controls }     (no model-level check)
  if model.reasoningEfforts declares ids and controls.reasoningEffort is given:
    must be one of them                           -> throw LLM_INVALID_CALL_CONFIG
  if model.maxOutputTokens:
    maxTokens = controls.maxTokens ?? model.maxOutputTokens
    reject controls.maxTokens > model.maxOutputTokens -> throw LLM_INVALID_CALL_CONFIG
  return Object.freeze({ route, model, reasoningEffort?, maxTokens? })
```

`prepareCall()` is a pure read: it builds a new frozen object and never writes to the caller's `route` or `controls`, and the same catalog is consulted as `listModels()` reports. The returned route is a fresh frozen copy, so a caller can spread the prepared values into a `ChatRequest` without sharing mutable state.

### Aggregation

```text
call(request, { signal }):
  parts = [], toolCalls = [], finishReason = undefined, usage = undefined
  for await (event of stream(request, { signal })):
    'text-delta' -> parts.push(event.text)
    'tool-call'  -> toolCalls.push({ callId, name, arguments })
    'done'       -> finishReason = event.finishReason; usage = event.usage
  if finishReason === undefined: throw LLM_PROVIDER_FAILED
  return { text: parts.join(''), toolCalls, finishReason, usage? }
```

`call()` adds no validation of its own and never retries; it is `stream()` plus a fold. Text is concatenated with no separator, tool calls are kept in arrival order, and `usage` is omitted from the reply when the provider's `done` event carried none.

### Error codes

| Code | Thrown when | Message |
|---|---|---|
| `LLM_INVALID_REQUEST` | the request fails the minimal contract, or a descriptor fails its structural rules | `invalid chat request: <the failing rule>`, or `invalid provider descriptor: <the failing field>` |
| `LLM_INVALID_CALL_CONFIG` | call controls fail validation, a reasoning effort does not match the catalog, or `maxTokens` exceeds the model's `maxOutputTokens` | `invalid call config: <the failing field or limit>` |
| `LLM_NO_PROVIDER` | no registration exists for `route.provider` | `no llm provider registered for "<provider>"` |
| `LLM_PROVIDER_CONFIG` | the provider is registered but its configuration is marked failed | `provider "<provider>" is not configured: <recorded error>` |
| `LLM_PROVIDER_FAILED` | the builder/factory threw, the provider stream threw, or `call()` saw no `done` | `provider "<provider>" failed: <original message>`, or `provider stream ended without a done event` |

Every rejection from the public surface is an `LlmError` carrying one of these five codes, and each code names the exact failing field in its message.

### Invariants

- Validation and lookup are synchronous; an invalid request never reaches a provider.
- A provider receives a deep copy that is frozen at every level; it cannot mutate caller data.
- Exactly one builder or factory call and one provider `stream()` per `stream()`/`call()`.
- Stream events are forwarded as the same objects, in the provider's order, with nothing inserted, merged, or dropped.
- `done` is never synthesized; `stream()` may end cleanly without it, and only `call()` treats that as failure.
- Registration identity is per call: unregistering an older registration cannot remove a newer one.
- The catalog is metadata only: an id that is not listed is still forwarded to the provider unchanged.
- A failed `configure()` leaves the previous configuration in place and only marks the provider unavailable.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `LlmRegistry`: registration, `mountProvider`, `configure`, `listProviders`, `listModels`, `resolveModel`, `prepareCall`, `has`, `stream`, `call`, descriptor/config validation, catalog merging, copy/freeze, error normalization, the `ctx.llm` augmentation, default export |
| [`src/types.ts`](src/types.ts) | `ProviderId`, `ModelRoute`, `LlmRole`, `LlmMessage`, `ToolSchema`, `LlmUsage`, `ChatRequest`, `FinishReason`, `ToolCall`, `StreamEvent`, `ChatReply`, `LlmProvider`, `ProviderFactory`, `LlmInputModality`, `LlmSystemPromptUpdate`, `LlmReasoningEffort`, `LlmModelInfo`, `LlmProviderDescriptor`, `LlmProviderConfig`, `LlmProviderInfo`, `LlmCallControls`, `LlmPreparedCall`, `LlmProviderCreateInput`, `LlmProviderBuilder`, `LlmErrorCode`, `LlmError` |
| [`tests/llm.spec.ts`](tests/llm.spec.ts) | The twenty-one contract tests, all against scripted providers |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The package-level contract is enough for most callers; read these when you need the mechanics underneath it.

- [`src/types.ts`](src/types.ts) — every shape in the layer and no behavior; the comments explain why `model` is opaque to the registry and why the catalog carries structure without vendor values.
- [`tests/llm.spec.ts`](tests/llm.spec.ts) — twenty-one contracts against scripted providers: registration, descriptor mounting, catalog merging, configuration diagnostics, call preparation, validation, passthrough, normalization, aggregation, freezing, cancellation, and fiber-scoped registration.
- [`../../llm/deepseek/src/index.ts`](../../llm/deepseek/src/index.ts) — a provider that fills this contract against a real HTTP API, with an injected `fetch` so it stays testable.
- [DSH reference implementation](../../../../deepseek-harness/packages/llm/llm/README.md) — the larger provider-neutral service in the reference implementation, for comparison.

-----

<a id="model-experience"></a>
## Model Experience

This package is on the path of every model request, but it formats nothing. What the model sees is whatever a provider adapter makes of the request; the registry's only guarantee is that the request arrives complete and unchanged.

### What the model sees

The messages the caller built, in caller order, with `role`, `content`, `toolCallId`, `name`, and `toolCalls` intact; the `tools` list when given, with each `parameters` object passed through unread; `maxTokens`, `temperature`, and `reasoningEffort` when given; and `route.model` as the model name. The registry adds no system prompt, no message, no tool, and no metadata, and it removes nothing: no trimming, no reordering, no deduplication, no history rewriting. `reasoningEffort` is opaque here — the catalog may gate it, but its meaning belongs to the provider.

### Token effect

None. The package does not count, estimate, truncate, or cap tokens; `maxTokens` travels as given, and `usage` in a reply is whatever the provider reported. `prepareCall()` can materialize `maxTokens` from a model's `maxOutputTokens`, but only into its own returned object — nothing is injected into the prompt, so the registry adds zero tokens by itself.

### KV Cache effect

None of its own. No cache state is kept between calls, and the messages array is copied, frozen, and forwarded without rewriting, so a provider that caches prompt prefixes sees a content-stable prefix as long as the caller's messages are unchanged. Cache hits, misses, and expiry belong to the provider.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

These are current constraints of the contract, not a task backlog.

- **One attempt per call.** No retry, no backoff, no fallback provider, no load balancing; a failure surfaces once and the caller decides what to do.
- **A mid-stream failure loses the aggregate.** `call()` rejects and the partial text is gone; use `stream()` when partial output matters.
- **One registration slot per provider.** The latest registration wins; there is no priority list and no multi-provider routing.
- **`has()` ignores the model.** A registered provider answers `has()` for every model name, including ones it would reject.
- **The catalog is not a whitelist.** A model that is absent from `models` is still forwarded to the provider unchanged; `prepareCall()` then skips every model-level check, and `resolveModel()` returns `undefined`.
- **A configuration failure is provider-level.** One bad `configure()` makes the whole provider unavailable (`has()` false, `stream()` throws `LLM_PROVIDER_CONFIG`); there is no per-model disabling and no degraded mode.
- **No key storage or discovery.** Descriptors and configurations carry environment-variable names, never values, and the registry never reads the environment itself.
- **The catalog is static.** It changes only through `mountProvider()`/`configure()`; there is no model discovery, refresh, or pricing data.
- **No default invention.** Missing `contextWindow`, `maxOutputTokens`, or `reasoningEfforts` stay absent; `prepareCall()` leaves those values `undefined` instead of guessing.
- **`prepareCall()` does not mutate requests.** It returns values; putting them into a `ChatRequest` is the caller's spread.
- **Request data must be plain JSON.** `Date`, `Map`, `Set`, `Buffer`, and class instances are rejected with `LLM_INVALID_REQUEST` naming the offending path; they are never silently converted, so the caller must serialize such values before building the request.
- **No cancellation of its own.** The signal is forwarded untouched; the registry neither aborts nor translates it.
- **No usage accounting.** `usage` is copied from `done` when present; nothing is summed across calls.
- **No tool execution.** `toolCalls` are data; running them belongs to a tool executor.
- **No `done` synthesis.** `stream()` can end without `done`, and a caller that needs an ending must supply it.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- `npm run check` — TypeScript plus the export JSDoc gate (and the client workspace check); `LlmRegistry`, `LlmError`, and every exported type carry JSDoc with `@param`/`@returns`, and every public method documents each parameter and its return value.
- `npm test` — node:test contracts under `packages/**/tests/*.spec.ts`; this package's twenty-one use scripted providers only, so no test needs a key or a network.
- `package.json` exports only `.` → `src/index.ts`; `cordis` is the only peer dependency, and the package imports nothing else.
- Validation is deliberately conservative: it names the exact failing field and stops there, because a registry that guessed at model semantics would have to be updated with every provider. The descriptor catalog follows the same rule — structure is checked, vendor facts are not invented.
- The two new error codes keep failures distinguishable: a request typo is `LLM_INVALID_REQUEST`, a bad control/config value is the matching config code, and a usable-looking but unconfigured provider is `LLM_PROVIDER_CONFIG` rather than `LLM_NO_PROVIDER`.

The exchange rate here is breadth for depth: one provider method, five error codes, one frozen request shape, and a catalog of declared facts buy every adapter in the repository the same caller contract.

</details>
