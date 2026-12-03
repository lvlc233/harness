---
description: "Provider middleware for global concurrency/RPM limits and first-event fallback across providers."
kind: "package-reference"
---

# @new-harness/llm-resilience

English | [中文](README.zh.md)

## Summary

`@new-harness/llm-resilience` wraps `ProviderFactory`s with two middlewares. `limitProvider` caps how many calls start at once (`concurrency`) and how many start per minute (`requestsPerMinute`), queueing instead of rejecting; `createLimiter` shares one quota across several factories. `fallbackProvider` switches to the declared backup providers only when the primary fails *before its first event*; after any event has been yielded the failure is passed through unchanged. Both keep the `LlmProvider` interface, event shapes, and the no-configuration behavior untouched.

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
import { createLimiter, fallbackProvider, limitProvider } from '@new-harness/llm-resilience'

const limited = limitProvider(factory, { concurrency: 2, requestsPerMinute: 60 })
const chain = fallbackProvider(primary, [
  { provider: 'openai', model: 'gpt-4o', factory: openaiFactory },
], { on: 'error-and-abort' })
```

`base` never asks for these wrappers directly: `<home>/llm.json` carries them and `@new-harness/bundle-core` applies them at provider mount.

```json
{
  "schemaVersion": 1,
  "limits": { "concurrency": 2, "requestsPerMinute": 60 },
  "fallback": [{ "provider": "deepseek", "to": "openai", "model": "gpt-4o" }]
}
```

`limits` is global across the built-in providers: one shared quota, so `concurrency: 1` serialises calls even across different providers. `fallback[].provider` is the primary, `to` is the backup; `to` must already be mounted and differ from `provider`, otherwise the entry is ignored with an `llm.json:` warning. Both keys are optional; without them nothing is wrapped. The `providers` command prints applied entries and ignored entries as `Harness.llmWarnings` lines, e.g. `llm.json: limits applied (concurrency=2, requestsPerMinute=60)` and `llm.json: fallback[0] applied: "deepseek" → "openai"`.

## Understand the implementation

**Limiting.** `limitProvider(factory, options)` builds one limiter and returns `(route) => limiter.wrap(factory(route))`. A permit is taken on the first `next()` of `stream()` (and before `call()`), and released in `finally` when the stream ends, throws, or is aborted, so in-flight events are never throttled. The queue is FIFO. `requestsPerMinute` is a 60-second sliding window over start timestamps; when the window is full the queue waits and re-checks every 25 ms instead of rejecting, and `now` is injectable so a test clock decides when the window frees. An `AbortSignal` that fires while queued removes the waiter immediately. `concurrency`/`requestsPerMinute` that are not positive integers are treated as absent; with neither there is no wrapper and the original factory is returned by identity.

**Fallback.** `fallbackProvider(primary, next, { on })` tries the primary and then each target in order. A pre-first-event failure is: the factory throws, the stream throws before its first `next()`, the first event is an `error` terminal, or (with `on: 'error-and-abort'`) the first event is an `aborted` terminal. Each attempt rebuilds the provider from its own factory and rewrites `request.route` to `{ provider, model }` so the adapter sees its own identity. Once anything has been yielded, a thrown error is rethrown and a terminal event is forwarded as-is — switching mid-stream would splice two token streams. If every attempt fails, the wrapper throws `LlmError` with code `LLM_PROVIDER_FAILED`, a message containing the tried chain (`primary/model-a → backup/model-b`), and `failure` carrying the last failure code. A caller-aborted signal never triggers a switch. Providers that expose a non-streaming `call()` get the same switch logic; a target without `call()` counts as a failed attempt.

**Layering.** `@new-harness/bundle-core` composes limit → fallback → retry → provider: one logical call holds one permit, retries happen inside a single attempt, and fallback only runs after that attempt's retries are exhausted.

## Further Exploration

- [`@new-harness/llm`](../../core/llm/README.md) — `LlmProvider`, `ProviderFactory`, `LlmError`, and failure codes.
- [`@new-harness/llm-retry`](../retry/README.md) — the first-event retry middleware that sits inside fallback.
- [`@new-harness/bundle-core`](../../bundle/core/README.md) — `<home>/llm.json` parsing and provider wiring.
- [`@new-harness/llm-openai`](../openai/README.md) — a provider whose stream fails before its first event without a key.

## Model Experience

### What the model sees

Nothing. Limits and fallback happen between the loop and the adapter; the request body is unchanged except for `route` when a fallback target is used.

### Token effect

A fallback attempt that failed before its first event usually bills little or nothing, but the successful attempt bills normally. Retries inside an attempt may bill even when they fail.

### KV Cache effect

None. Later attempts resend the same messages; the provider may or may not reuse its own cache.

## Known Limitations and Deferred Work

- **One fallback level.** Targets are tried in declaration order and are not themselves fallback roots; a chain of chains is not supported.
- **No failure classification for switching.** Any pre-first-event failure switches, including auth errors that another provider cannot fix. `on` only decides whether a provider-side `aborted` counts.
- **No jitter, backoff, or circuit breaker.** Waiting is a fixed FIFO queue; retry policy belongs to `@new-harness/llm-retry`.
- **Window re-check granularity.** A full `requestsPerMinute` window is re-checked every 25 ms, so admission can be up to 25 ms late.
- **Fallback targets use the startup snapshot.** They are built from the parsed `llm.json` config; the primary uses the registry's current config.
- **`call()` is not part of `LlmProvider`.** It is detected at runtime; wrappers only expose it when the wrapped provider has it.

## Dev Note

Resilience belongs in provider middleware, next to retry: the loop keeps one clean error path, and the number of simultaneous calls and the provider order are decisions the host makes from configuration, not from the adapter.
