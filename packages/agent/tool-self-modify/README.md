---
description: "self_modify tools: hand a change to a child agent in an isolated candidate worktree, then keep or cancel the candidate over the supervisor control plane."
kind: "package-reference"
---

# @new-harness/tool-self-modify

English | [中文](README.zh.md)

## Summary

`@new-harness/tool-self-modify` declares three tools on `ctx.tools` — `self_modify`, `self_modify_keep`, and `self_modify_cancel` — that drive the supervisor's control plane at `HARNESS_SUPERVISOR_URL` over HTTP. It writes no code itself: `self_modify` posts an instruction, the supervisor builds a candidate worktree and a candidate, and the parent agent inspects the preview URL, then keeps or cancels that candidate. Without `HARNESS_SUPERVISOR_URL` the tools are not declared at all, so a standalone host never advertises a control plane it does not have.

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

```text
import { SelfModifyTool } from '@new-harness/tool-self-modify'

new SelfModifyTool(ctx, { selection: { provider: 'deepseek', model: 'deepseek-chat' } })
```

`selection` is only a default for the child agent; both `provider` and `model` can be overridden per `self_modify` call. `hostd` mounts the tools only when it is itself supervised (`HARNESS_SUPERVISOR_URL` is set), and logs a mount failure instead of hiding it.

`self_modify` takes `{ instruction, label?, provider?, model? }` and returns JSON with `outcome: "candidate-ready"`, the worktree id, the candidate id, `previewUrl`, and — for a `world` candidate — `hostdUrl`. `self_modify_keep` and `self_modify_cancel` take `{}`.

## Understand the implementation

All three tools go through one `call()` that POSTs JSON to `${HARNESS_SUPERVISOR_URL}${path}` with a 20-minute timeout, because a candidate build can take that long.

A failure that produced no HTTP response is retried: up to three attempts with a 200 ms then 400 ms backoff. This is what keeps a supervisor restart from failing the turn on the first refused connection. A `TimeoutError` or an `AbortError` is not retried — after 20 minutes the request was already delivered, and repeating `self-modify` could create a second candidate. Once the supervisor answers at all, the answer is final: a 4xx/5xx is turned into `supervisor refused (<code>): <message>` and never retried, so a `409 busy` reaches the model as a refusal instead of a retry storm. When the retries run out, the tool reports `cannot reach supervisor at <url> after N attempt(s): <cause>`; the cause is never swallowed into an empty result.

The supervisor's error body is read as `{ error: { code, message } }`; without that shape the HTTP status becomes the code (`http-<status>`). A response with an empty body parses to `undefined`, which the `keep` path surfaces as `current: undefined` rather than inventing a value.

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md) — how tools are declared and executed.
- [`apps/supervisor`](../../../apps/supervisor) — the process that owns `/self-modify` and the candidate lifecycle.
- [`apps/hostd`](../../../apps/hostd/README.md) — the host that mounts these tools when it is supervised.

## Model Experience

### What the model sees

Three tool descriptions: `self_modify` explains that it works in an isolated candidate worktree, does not touch the live workspace, and must be followed by `self_modify_keep` or `self_modify_cancel`. Its result is JSON, so the model reads `previewUrl`/`hostdUrl` and decides the next call.

### Token effect

The tool content is one small JSON object; the child agent's work happens behind the supervisor and never enters the parent's context.

### KV Cache effect

None on the child side: the child runs in its own session in the candidate worktree.

## Known Limitations

- **The supervisor is the only backend.** There is no local fallback: without `HARNESS_SUPERVISOR_URL` there are no tools.
- **Retries are bounded and blind.** A network failure is retried even for `self-modify`, so a supervisor that accepted the request but failed to answer within the timeout is not retried, while a connection refused before the request was delivered is. A retried `self-modify` that the supervisor had already accepted can leave an unreferenced candidate; `self_modify_cancel` cancels the newest candidate only.
- **No streaming.** The call returns when the candidate is built or fails.
- **No cancellation from the model.** The 20-minute timeout is the only bound; the model cannot abort a running build.

## Dev Note

The retry lives in one place (`call()`), so `keep` and `cancel` inherit it; there is no per-tool retry switch. The retryable decision is `ControlUnreachableError.retryable`, set where the fetch failure is caught, and it is the only place that knows which errors mean "the endpoint was not there".
