---
description: "Provider middleware that retries a stream only before the first event is yielded."
kind: "package-reference"
---

# @new-harness/llm-retry

English | [中文](README.zh.md)

## Summary

`@new-harness/llm-retry` wraps any `LlmProvider`. If the inner stream throws before yielding its first event, it retries with exponential backoff; once any event has been yielded, failures are rethrown without retrying. `retryFactory` applies the same behavior to a `ProviderFactory`.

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
import { createRetryingProvider, retryFactory } from '@new-harness/llm-retry'

const provider = createRetryingProvider(inner, { retries: 2, baseDelayMs: 250 })
const factory = retryFactory(makeProvider, { retries: 2 })
```

`base` exposes `retries`; the CLI exposes `--retries <n>`.

## Understand the implementation

The wrapper tracks whether any event has been yielded. On error: if yielded, or attempts exhausted, or the signal aborted, rethrow; otherwise increment the attempt, call `onRetry`, wait `baseDelayMs * 2^(attempt-1)` (abort-aware), and reopen the inner stream. This preserves streaming and avoids duplicate output, at the cost of not retrying mid-stream failures.

## Further Exploration

- [`@new-harness/llm`](../../core/llm/README.md) — provider interface.
- [`@new-harness/base`](../../bundle/base/README.md) — `retries` option.
- [`@new-harness/llm-deepseek`](../deepseek/README.md) — a provider to wrap.

## Model Experience

### What the model sees

Nothing; retrying happens before the request's first event reaches the loop.

### Token effect

A failed attempt may still bill tokens; the successful attempt is normal.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **No mid-stream retry.** Once a delta is visible, failures surface.
- **No error classification.** Rate limits, auth errors, and transient failures all retry.
- **Fixed exponential backoff.** No jitter or Retry-After handling.
- **No circuit breaker.**
- **Timeout is the caller's.** The wrapper does not add one.

## Dev Note

Retry belongs in provider middleware: the loop keeps one clean error path, and a different provider backend can choose its own retry policy.
