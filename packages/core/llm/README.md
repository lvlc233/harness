---
description: "The `LlmRegistry` service behind `ctx.llm`: provider registration by route, minimal request validation, deep-frozen requests, passthrough streaming, reply aggregation, and the three `LLM_*` error codes."
kind: "package-reference"
---

# @new-harness/llm

English | [中文](README.zh.md)

## Summary

`@new-harness/llm` provides `ctx.llm` — an `LlmRegistry` service that owns a provider registry, validates a `ChatRequest` against a minimal contract, deep-copies and freezes it, builds a provider for `route.provider`, and then either forwards that provider's `StreamEvent` stream untouched or aggregates it into a `ChatReply`. It holds no model connection and performs no HTTP: providers are registered from outside and keep their connection details in their own closures. Mount it when a loop, a tool executor, or a UI needs one provider-neutral way to call a model. Mounting the service starts nothing; until a provider is registered, `stream()` throws `LLM_NO_PROVIDER` and `call()` rejects with it.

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

Validation happens at call time, synchronously, and always before the provider lookup. It catches caller typos only:

- `route.provider` and `route.model` must be non-empty after trimming.
- `messages` must be a non-empty array.
- A `role: 'tool'` message must carry a non-empty `toolCallId`.
- `toolCalls` may appear only on `assistant` messages, must be an array, and each entry needs a non-empty `callId`, a non-empty `name`, and a string `arguments`.
- `maxTokens`, when present, must be a positive integer.
- `temperature`, when present, must be a finite number within `[0, 2]`.

Nothing else is checked. Model names, context limits, tool schemas, and the JSON inside `arguments` are provider concerns and are passed through unread.

### Registration rules

- A factory is registered per `ProviderId`; the most recent registration for a provider wins, and `has(route)` looks only at `route.provider`, never at `route.model`.
- The returned disposer removes exactly the registration it installed. Unregistering an already-replaced registration changes nothing, and calling it twice is a no-op.
- Registration goes through `ctx.effect()`, so a registration made on a child fiber disappears when that fiber is disposed.
- The factory is called once per `stream()`/`call()`, receives the frozen `ModelRoute`, and may keep connection state in its closure. Switching models under one provider needs no re-registration.

### Replies and failures

`call()` joins every `text-delta` in arrival order into `text`, collects `tool-call` events in arrival order, and takes `finishReason` and optional `usage` from the single `done` event. A stream that ends without `done` rejects with `LLM_PROVIDER_FAILED`. Provider errors — thrown by the factory or mid-iteration — become `LLM_PROVIDER_FAILED` with the original text appended; events already yielded before the failure were delivered and are not replayed.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the package realizes the behavior above; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

The package is a registry plus a marshal, not a client. `LlmRegistry` owns one map from `ProviderId` to a factory and three operations: register, look up, forward. The provider contract is a single method, so an adapter can be twenty lines or wrap a vendor SDK, and this package never learns which. Two decisions keep the seam narrow: the request is copied and frozen before it leaves the registry, and every failure is normalized to one of three codes so callers never branch on provider-specific errors.

### Request path

```text
stream(request, { signal }):
  assertValidRequest(request)                    -> throw LLM_INVALID_REQUEST
  frozen = freezeData(copyData(request))
  provider = registrations[route.provider].factory(frozen.route)
                                                 -> throw LLM_NO_PROVIDER
                                                 -> wrap factory errors as LLM_PROVIDER_FAILED
  return forward(provider, frozen, signal)       -> wrap iteration errors as LLM_PROVIDER_FAILED
```

Validation runs first, so a malformed request reports `LLM_INVALID_REQUEST` even when no provider is registered. `stream()` performs validation and the factory call in its own body, which is why both failures are thrown synchronously rather than on first iteration.

### Copy and freeze

`copyData()` rebuilds arrays and plain-object values recursively; a `Date`, a `Map`, a `Set`, a `Buffer`, or a class instance is rejected with `LLM_INVALID_REQUEST` and the path that reached it, instead of being flattened to `{}`. `freezeData()` then freezes every object it reaches, top-down. The provider therefore receives a structure it cannot mutate, sharing nothing with the caller's objects: assigning to `request.messages[0].content` throws, and the caller's array is unaffected in any case. The cost is a second copy of the request per call, which is deliberate — a provider must not be able to rewrite what the caller thinks it sent.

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
| `LLM_INVALID_REQUEST` | the request fails the minimal contract | `invalid chat request: <the failing rule>` |
| `LLM_NO_PROVIDER` | no registration exists for `route.provider` | `no llm provider registered for "<provider>"` |
| `LLM_PROVIDER_FAILED` | the factory threw, the provider stream threw, or `call()` saw no `done` | `provider "<provider>" failed: <original message>`, or `provider stream ended without a done event` |

Every rejection from the public surface is an `LlmError` carrying one of these three codes, and each code names the exact failing field in its message.

### Invariants

- Validation and lookup are synchronous; an invalid request never reaches a provider.
- A provider receives a deep copy that is frozen at every level; it cannot mutate caller data.
- Exactly one factory call and one provider `stream()` per `stream()`/`call()`.
- Stream events are forwarded as the same objects, in the provider's order, with nothing inserted, merged, or dropped.
- `done` is never synthesized; `stream()` may end cleanly without it, and only `call()` treats that as failure.
- Registration identity is per call: unregistering an older registration cannot remove a newer one.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `LlmRegistry`: registration, `has`, `stream`, `call`, request validation, copy/freeze, error normalization, the `ctx.llm` augmentation, default export |
| [`src/types.ts`](src/types.ts) | `ProviderId`, `ModelRoute`, `LlmRole`, `LlmMessage`, `ToolSchema`, `LlmUsage`, `ChatRequest`, `FinishReason`, `ToolCall`, `StreamEvent`, `ChatReply`, `LlmProvider`, `ProviderFactory`, `LlmErrorCode`, `LlmError` |
| [`tests/llm.spec.ts`](tests/llm.spec.ts) | The thirteen contract tests, all against scripted providers |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The package-level contract is enough for most callers; read these when you need the mechanics underneath it.

- [`src/types.ts`](src/types.ts) — every shape in the layer and no behavior; the comments explain why `model` is opaque to the registry.
- [`tests/llm.spec.ts`](tests/llm.spec.ts) — thirteen contracts against scripted providers: registration, validation, passthrough, normalization, aggregation, freezing, cancellation, and fiber-scoped registration.
- [`../../llm/deepseek/src/index.ts`](../../llm/deepseek/src/index.ts) — a provider that fills this contract against a real HTTP API, with an injected `fetch` so it stays testable.
- [DSH reference implementation](../../../../deepseek-harness/packages/llm/llm/README.md) — the larger provider-neutral service in the reference implementation, for comparison.

-----

<a id="model-experience"></a>
## Model Experience

This package is on the path of every model request, but it formats nothing. What the model sees is whatever a provider adapter makes of the request; the registry's only guarantee is that the request arrives complete and unchanged.

### What the model sees

The messages the caller built, in caller order, with `role`, `content`, `toolCallId`, `name`, and `toolCalls` intact; the `tools` list when given, with each `parameters` object passed through unread; `maxTokens` and `temperature` when given; and `route.model` as the model name. The registry adds no system prompt, no message, no tool, and no metadata, and it removes nothing: no trimming, no reordering, no deduplication, no history rewriting.

### Token effect

None. The package does not count, estimate, truncate, or cap tokens; `maxTokens` travels as given, and `usage` in a reply is whatever the provider reported. Nothing is injected into the prompt, so the registry adds zero tokens by itself.

### KV Cache effect

None of its own. No cache state is kept between calls, and the messages array is copied, frozen, and forwarded without rewriting, so a provider that caches prompt prefixes sees a content-stable prefix as long as the caller's messages are unchanged. Cache hits, misses, and expiry belong to the provider.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

These are current constraints of the contract, not a task backlog.

- **One attempt per call.** No retry, no backoff, no fallback provider, no load balancing; a failure surfaces once and the caller decides what to do.
- **A mid-stream failure loses the aggregate.** `call()` rejects and the partial text is gone; use `stream()` when partial output matters.
- **One registration slot per provider.** The latest factory wins; there is no priority list and no multi-provider routing.
- **`has()` ignores the model.** A registered provider answers `has()` for every model name, including ones it would reject.
- **Request data must be plain JSON.** `Date`, `Map`, `Set`, `Buffer`, and class instances are rejected with `LLM_INVALID_REQUEST` naming the offending path; they are never silently converted, so the caller must serialize such values before building the request.
- **No cancellation of its own.** The signal is forwarded untouched; the registry neither aborts nor translates it.
- **No usage accounting.** `usage` is copied from `done` when present; nothing is summed across calls.
- **No tool execution.** `toolCalls` are data; running them belongs to a tool executor.
- **No `done` synthesis.** `stream()` can end without `done`, and a caller that needs an ending must supply it.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- `npm run check` — TypeScript plus the export JSDoc gate; `LlmRegistry`, `LlmError`, and every exported type carry JSDoc with `@param`/`@returns`.
- `npm test` — node:test contracts under `packages/**/tests/*.spec.ts`; this package's thirteen use scripted providers only, so no test needs a key or a network.
- `package.json` exports only `.` → `src/index.ts`; `cordis` is the only peer dependency, and the package imports nothing else.
- Validation is deliberately conservative: it names the exact failing field and stops there, because a registry that guessed at model semantics would have to be updated with every provider.

The exchange rate here is breadth for depth: one provider method, three error codes, and one frozen request shape buy every adapter in the repository the same caller contract.

</details>
