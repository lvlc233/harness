---
description: "self_modify tools: hand a change to a child agent in an isolated candidate worktree, then keep or cancel the candidate over the supervisor control plane."
kind: "package-reference"
---

# @new-harness/tool-self-modify

English | [中文](README.zh.md)

## Summary

`@new-harness/tool-self-modify` declares three tools on `ctx.tools` — `self_modify`, `self_modify_keep`, and `self_modify_cancel` — that drive the supervisor's control plane at `HARNESS_SUPERVISOR_URL` over HTTP. It writes no code itself: `self_modify` posts an instruction, the supervisor commits the candidate worktree, builds a candidate from that commit, and the parent agent inspects the preview URL, then keeps or cancels that candidate. Keep runs the supervisor's gate and lands the commit into the live branch before switching the pointer; a change that produces no artifact (docs, tests, scripts) is landed immediately and returns `kind: "source"`. Without `HARNESS_SUPERVISOR_URL` the tools are not declared at all, so a standalone host never advertises a control plane it does not have.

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

`self_modify` takes `{ instruction, label?, provider?, model? }` and returns JSON with `outcome: "candidate-ready"`, the worktree id, the candidate kind (`world`, `shell` or `full`), the candidate id, `previewUrl`, and — for a `world` or `full` candidate — `hostdUrl`. When the child only changed files that produce no artifact it returns `outcome: "source-landed"` with the landed commit instead. `self_modify_keep` and `self_modify_cancel` take `{}`.

## Understand the implementation

All three tools go through one `call()` that POSTs JSON to `${HARNESS_SUPERVISOR_URL}${path}` with a 30-minute timeout. That number is a budget, not a guess: the supervisor allows 20 minutes for the child agent, 3 minutes for the build, plus candidate freeze, boot and preview-health steps. A shorter timeout would cut a legitimate long build short, and a timeout is never “fixed” by retrying.

A failure that produced no HTTP response at all is retried: up to three attempts with a 200 ms then 400 ms backoff. That covers only a brief connection blip. A supervisor restart does not lose the candidate: on startup the supervisor resumes `state.candidate` — a shell candidate gets its read-only preview reopened, a world candidate gets its hostd rebooted and its read-write preview reopened — and only an unrecoverable candidate is cleaned up and journalled as `candidate-recovery-failed`. After a restart `/candidate` therefore usually still holds the same candidate, and the tool reports what it reads instead of claiming anything survived on its own.

A `TimeoutError` or an `AbortError` is not retried: after 30 minutes the request was already delivered, and repeating `self-modify` could create a second candidate.

When the supervisor does answer, the answer is final in the sense that the tool never re-sends the mutation on its own:

- `200` is returned to the model as-is (`candidate-ready`, `kept`, `cancelled`).
- `409` means “this may already have happened, the response was lost”. The tool does not retry and does not report a plain failure: it reads `GET /status` and `GET /candidate` and answers with an `outcome` plus the real state:
  - `candidate-exists` — `/candidate` shows a candidate; the earlier `self_modify` was processed;
  - `applied` — `keep`: no candidate remains and `current.releaseId` is the release this tool created; `cancel`: no candidate remains and this tool had created one;
  - `not-applied` — the candidate is still there, so the keep/cancel did not run;
  - `unknown` — the state read itself failed (`stateError` carries why) or nothing proves either way. Only `unknown` is reported as a tool error.
- Any other 4xx/5xx is a plain refusal: `supervisor refused (<code>): <message>`, never retried, never read back.

When the retries run out, the tool reports `cannot reach supervisor at <url> after N attempt(s): <cause>`; the cause is never swallowed into an empty result. The supervisor's error body is read as `{ error: { code, message } }`; without that shape the HTTP status becomes the code (`http-<status>`).

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md) — how tools are declared and executed.
- [`apps/supervisor`](../../../apps/supervisor) — the process that owns `/self-modify` and the candidate lifecycle.
- [`apps/hostd`](../../../apps/hostd/README.md) — the host that mounts these tools when it is supervised.

## Model Experience

### What the model sees

Three tool descriptions: `self_modify` explains that it works in an isolated candidate worktree, that the live workspace and live branch stay untouched until `self_modify_keep`, and that it must be followed by `self_modify_keep` or `self_modify_cancel`. Its result is JSON, so the model reads `previewUrl`/`hostdUrl` and decides the next call.

### Token effect

The tool content is one small JSON object; the child agent's work happens behind the supervisor and never enters the parent's context.

### KV Cache effect

None on the child side: the child runs in its own session in the candidate worktree.

## Known Limitations

- **The supervisor is the only backend.** There is no local fallback: without `HARNESS_SUPERVISOR_URL` there are no tools.
- **A restart resumes the candidate, or reports that it could not.** On startup the supervisor reopens the preview (shell) or reboots the candidate hostd and reopens the preview (world); a candidate that cannot be resumed is cleaned up and journalled as `candidate-recovery-failed`. The tool never retries `self_modify` to “get one back”: a lost candidate stays lost and the model is told so.
- **A retry can start a second child agent.** If a `self-modify` request is still running when its response is lost, the retried request starts another worktree/child agent. Both eventually try to create a candidate and the supervisor keeps exactly one (`candidate-exists` rejects the loser), but the loser's worktree is orphaned. The control plane has no request id to deduplicate on, so this is a real cost of automatic retry, not something the tool hides.
- **No retry or timeout overrides.** The retry count, backoff and control timeout are module constants; a host cannot configure different numbers.
- **No streaming.** The call returns when the candidate is built or fails.
- **No cancellation from the model.** The 30-minute timeout is the only bound; the model cannot abort a running build.

## Dev Note

The retry, the 409 read-back and the payload shape live in one place (`call()` plus `conflictResult()`), so `keep` and `cancel` inherit them; there is no per-tool retry switch. The retryable decision is `ControlUnreachableError.retryable`, set where the fetch failure is caught, and it is the only place that knows which errors mean "the endpoint was not there". The 409 read-back is deliberately limited to 409: a 400/5xx has an unambiguous meaning and is surfaced verbatim instead of being wrapped in a state snapshot.
