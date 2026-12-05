---
description: "Background jobs: the ctx.jobs registry (registration, settlement, bounded output ring, model cursor, owner isolation), the process-local implementation, and the job_start / job_list / job_output / job_kill tools."
kind: "package-reference"
---

# @new-harness/jobs

English | [中文](README.zh.md)

## Summary

`@new-harness/jobs` provides `ctx.jobs` plus four model-facing tools: `job_start`, `job_list`, `job_output` and `job_kill`. Every job gets a stable id (`<kind>-<16 lowercase hex>`), a kind, a label, an owning session, the tool that started it, a status (`running` / `stopping` / `completed` / `killed` / `failed`), an exit code, start/end times, and a bounded output ring. When the job is one attempt of a durable task (`task_start` / `task_retry`), the projection's `tool` names that entry and `/api/jobs` is the attempt-level view; the task record owns the product-level state. Reads take two paths: the model-side `read()` advances that job's cursor and hands the model only new content, while human observation `readAt()` reads the same ring by absolute byte offset and never moves the cursor. Registration and settlement are written synchronously to the owning session's record as `job/start` / `job/end`, so after a resume the history is still listable but **never replayed** — the output ring lives only in the process. Jobs are isolated by owner: another session can neither read nor stop them, while jobs started without an owner are open to any caller.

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

A row only calls one mount function: when `ctx.jobs` is absent it first creates the local registry, then declares the four tools.

```text
import { mountJobTools } from '@new-harness/jobs'

mountJobTools(ctx, {
  cwd: process.cwd(),
  approve: async () => true, // falls back to ctx.approval, then to deny
  retainBytes: 256 * 1024,   // running-phase output retention
})
```

Tools:

- `job_start { command }` → a job projection as JSON (id, kind, label, owner, tool, status, times, byte counts);
- `job_list {}` → jobs visible to this session (its own plus unowned ones);
- `job_output { id, offset?, tail? }` → without `offset`, read from the model cursor to the end and advance it; with `offset`, re-read by absolute byte offset without consuming the cursor; `tail` only trims the returned text;
- `job_kill { id }` → cancel and await settlement, returning `{ id, status, detail? }`.

Service API (`ctx.jobs`):

| Method | Semantics |
|---|---|
| `start(spec)` | Pre-check kind/label/run and the concurrency limit; register, then invoke the producer asynchronously and return the `running` projection immediately |
| `list(owner?)` | With an owner: its own jobs plus unowned ones; without one: only unowned jobs; newest start first |
| `get(id, owner?)` | Visibility-checked projection; invisible and missing both return `undefined` |
| `read(id, owner?)` | Model-cursor read returning `{ job, output, from, nextOffset, lostBytes }` |
| `readAt(id, owner?, offset)` | Human observation by absolute byte offset; never moves the cursor |
| `wait(id, owner?, timeoutMs?)` | Wait for settlement or timeout, returning `{ job, timedOut }` |
| `kill(id, owner?, reason?)` | Move to `stopping`, call the producer's cancel, await settlement; force `killed` on timeout |
| `remove(id, owner?)` | Drop a settled job's record |

Options (all optional): `maxConcurrentJobsPerOwner` (default 10; unowned jobs use their own bucket), `retainBytes` (running retention, default 256 KiB), `settledRetainBytes` (post-settlement retention, default 16 KiB), `killTimeoutMs` (default 5 s).

Starting a job follows the same order as `run_command`: approval first (deny by default), then sandbox `prepare()`, and refusal when no sandbox is available instead of running bare. Only after those pre-checks does it register, so a rejection leaves neither an id nor execution resources.

## Understand the implementation

### Ring and cursor

Each job owns an `OutputRing { text, start, total }`: `start` is the absolute offset of the ring's first byte and `total` counts every appended byte. Appends drop from the head once `retainBytes` is exceeded (UTF-8 safe, never splitting a multi-byte character), and `readAt(offset)` clamps to `start` while reporting `lostBytes`. Settlement trims the ring to `settledRetainBytes` but **never drops bytes the model cursor has not consumed**: the model's first terminal read still receives everything retained during the run, and only after that read does the ring shrink. Both `stdout` and `stderr` enter the ring; the `log` channel only reaches observers, not model-visible output.

### Settlement and lifecycle

`settle()` runs once: it derives the terminal status from the producer's result and any kill reason (a job that was asked to stop always ends `killed`, even when the producer only observed "exit code 1 / signal"), trims the ring, writes `job/end`, emits `jobs/settled`, and releases waiters. `job/start` is appended synchronously at registration; `job/end` synchronously at settlement. A failed append is reported on stderr and never blocks execution — consumers must keep records without a settlement as incomplete history.

The registry also emits two Cordis events, `jobs/start(job)` and `jobs/settled(job)`. Entrances without an in-session push channel (the Web tasks page) poll `/api/jobs`; the CLI reads the registry directly in its REPL. The durable form of a completion notification is `job/end`.

### Owner and disposal

The owner is the session id that started the job; tools read it from `context.agent.sessionId`. Visibility: unowned jobs are open to every caller, owned jobs only to the same owner; invisible is treated as missing so foreign ids are not leaked. On disposal every live job is cancelled and its producer awaited; a throwing cancel or a timeout forcibly settles the record as `killed` (with the reason in `detail`) so disposal never blocks.

### Process trees

On Windows `shell: true` starts a `cmd.exe`; killing only that shell leaves the real grandchild running (it keeps writing to the pipe and the job never settles). Windows therefore uses `taskkill /T /F` to end the whole tree and only falls back to `kill()` on failure; other platforms call `kill()` directly.

## Further Exploration

- [`@new-harness/record`](../../core/record/README.md) — the `job/start` / `job/end` shapes and the "incomplete history" rule.
- [`@new-harness/tool-shell`](../../shell/tool-shell/README.md) — foreground commands sharing the same approval and sandbox path.
- [`@new-harness/host-api`](../../host/api/README.md) — the HTTP projection at `/api/jobs`.
- [`apps/cli`](../../../apps/cli/README.md) and [`apps/web`](../../../apps/web/README.md) — the two real entrances with job views.

## Model Experience

### What the model sees

The four tools and their JSON results. `job_start` returns a projection; `job_output` without `offset` returns only output after the cursor (`from` / `nextOffset` / `lostBytes`, plus `exitCode` and `detail` when available), while a call with `offset` re-reads retained output; `job_kill` returns the settled status. The model never sees `job/start` / `job/end` — those do not enter model history.

### Token effect

Each read hands the model only new output; the ring cap bounds how much one read can return, and dropped bytes are reported as `lostBytes`. The JSON wrapper adds a few dozen tokens per projection.

### KV Cache effect

Job events do not change the request prefix. `job_output` results append like any other tool result and never rewrite history.

## Known Limitations and Deferred Work

- **Jobs live only in the process.** A restart loses the registry and the output rings; `job/start` / `job/end` remain in the session record as read-only history (the Web tasks page renders it with `live: false`).
- **Teardown settlement may miss the disk.** Harness disposal flushes the session file before the fiber cascade, while a live job's `job/end` is written during that cascade; if the process exits immediately afterwards the event can be lost — a record without a settlement stays `unknown`, with no inference and no replay. Settlements that happen during normal operation (job ends, process exits later) are persisted.
- **No in-session model push.** Completion is the `job/end` event plus `jobs/settled`; the model must still call `job_output` to read output.
- **The ring is a best-effort preview, not a terminal transcript.** Old bytes beyond the cap are lost, and `stdout` / `stderr` are concatenated in arrival order without channel markers.
- **Process-tree termination is platform-specific.** Windows kills the whole tree with `taskkill /T /F`; elsewhere only the direct child is killed, and grandchildren may survive depending on the shell.
- **No stdin, no scheduling, no cross-process control.** Jobs are one-way; a standalone CLI process has no live registry, so it can only read history — live output and stopping happen in the chat REPL or the Web host.
- **The concurrency limit hard-rejects.** No queue and no preemption: at the limit `job_start` fails and tells the model to wait for one job or kill it.
- **Kill reasons are concatenated with producer results.** Both are kept (for example `cancelled by the user; stopped by signal SIGTERM`) instead of being normalized.

## Dev Note

Jobs exist because some commands are long enough that the agent must not block a turn on them. The registry is a process-local implementation, but the lifecycle events are a durable contract: an interval with a `job/start` but no `job/end` must be kept as incomplete by readers. The eight contracts in `tests/jobs.spec.ts` cover the state machine, ring and cursor, owner isolation, lifecycle events, concurrency limit, disposal and fail-closed paths; the three contracts in `packages/host/api/tests/jobs-api.spec.ts` cover the HTTP list/output/kill routes and resume history.
