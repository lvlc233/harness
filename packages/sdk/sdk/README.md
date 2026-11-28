---
description: "Programmatic harness client: createClient({...}) gives run(prompt), streaming events, session id, and close(), on top of createHarness."
kind: "package-reference"
---

# @new-harness/sdk

English | [中文](README.zh.md)

## Summary

`@new-harness/sdk` wraps `createHarness` in a small programmatic client. `createClient(options)` returns `{ sessionId, run(prompt), close() }`; `onEvent` receives `delta`, `tool`, `tool-result`, and `done` events. The SDK owns no composition: services, tools, sessions, and persistence all come from `@new-harness/base`.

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
import { createClient } from '@new-harness/sdk'

const client = await createClient({
  cwd: process.cwd(),
  onEvent: (event) => {
    if (event.type === 'delta') process.stdout.write(event.text)
  },
})

const answer = await client.run('hello')
await client.close()
```

`run()` waits for the turn to become idle and returns the last `assistant/message` written during that turn.

## Understand the implementation

The client subscribes once to `loop/delta` and `record/append`, emits SDK events, and on `run()` records the current `record.seq`, sends the prompt, awaits `whenIdle()`, then scans events from that seq for the final assistant text. `close()` removes listeners and disposes the harness; a second call is a no-op. `run()` after close, or with a blank prompt, rejects.

## Further Exploration

- [`@new-harness/base`](../../bundle/base/README.md) — the composition behind the client.
- [`@new-harness/loop`](../../agent/loop/README.md) — the turn loop that emits deltas.

## Model Experience

### What the model sees

The same system prompt, history, and tools as the CLI; the SDK is another host, not another model.

### Token effect

Identical to the CLI for the same session.

### KV Cache effect

Depends on the chosen preset and environment settings, not on the SDK.

## Known Limitations and Deferred Work

- **One turn at a time.** `run()` is not safe to call concurrently.
- **No abort per run.** Use `close()` or extend the client; there is no `cancel()` yet.
- **Text only.** Tool calls and results are events, not returned values.
- **No resume helper.** Pass `sessionId`/`resume` through `HarnessOptions`.
- **Thin by design.** Anything deeper belongs in `base` or a host.

## Dev Note

The SDK exists so embedders do not import `base` directly and reimplement turn bookkeeping. It stays a facade: if a method needs new composition, it belongs in `base`, not here.
