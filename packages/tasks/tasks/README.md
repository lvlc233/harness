---
description: "Durable task library across restarts: the ctx.tasks journal under <home>/tasks, pending/running/completed/failed/interrupted/cancelled records with attempt history, execution through ctx.jobs, the task_create/task_list/task_start/task_retry/task_cancel tools, the /api/tasks routes, and the CLI tasks command."
kind: "package-reference"
---

# @new-harness/tasks

English | [中文](README.zh.md)

## Summary

`@new-harness/tasks` provides `ctx.tasks`, a durable task library stored in `<home>/tasks/tasks.jsonl`. A task has an id, a kind (v1 only `shell`), a one-line title, the instruction to run, a status (`pending` / `running` / `completed` / `failed` / `interrupted` / `cancelled`), an `attempts` counter, the full attempt history, an owning session, timestamps, and the last error / result summary. Creation writes `pending`; `task_start` runs it through the existing `ctx.jobs` registry and records the job id; the job's settlement writes `completed` / `failed` back; a process restart marks every still-`running` task `interrupted` with an explicit reason and **never re-runs it**; only `task_retry` starts a new attempt (`attempts + 1`) while keeping the old records. The same library is reachable through five model tools, the `/api/tasks` HTTP routes, and the read-only CLI `tasks` command. The **tool path** asks `ctx.approval` before starting or retrying (same semantics as `job_start`: a missing provider is a denial); the HTTP `start`/`retry` routes are explicit user actions and do not ask again.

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

One row mounts the library: it registers `ctx.tasks` and declares the five tools. Execution needs `ctx.jobs` (the row after `jobs`) and `ctx.shell` (the `shell-provider` row); without jobs, `start` fails clearly, and without shell the attempt settles as `failed` instead of running bare.

```text
import { mountTaskTools } from '@new-harness/tasks'

const dispose = await mountTaskTools(ctx, { home: '<home>', cwd: '<cwd>' })
```

The service is the programmatic surface; `owner` is the caller's session id and follows the same isolation rule as jobs (an owned task is invisible to other sessions, an unowned task is visible to all):

```text
const task = await ctx.tasks.create({ title: 'say done', instruction: 'echo done', owner: sessionId })
await ctx.tasks.start(task.id, sessionId)             // pending -> running, submits a job
const current = await ctx.tasks.get(task.id, sessionId)
await ctx.tasks.retry(task.id, sessionId)             // failed/interrupted/cancelled -> running, attempts + 1
await ctx.tasks.cancel(task.id, sessionId)            // pending -> cancelled; running -> jobs.kill
const visible = await ctx.tasks.list(sessionId)
```

Tools (names are stable):

| Tool | Input | Meaning |
|---|---|---|
| `task_create` | `{ title, instruction, kind? }` | Write a `pending` task owned by the calling session |
| `task_list` | `{}` | List visible tasks, newest update first |
| `task_start` | `{ id }` | Ask approval, then submit the pending task to `ctx.jobs` and return it as `running`; a rejection leaves it `pending` |
| `task_retry` | `{ id }` | Ask approval, then start a new attempt for a failed/interrupted/cancelled task; `attempts + 1` |
| `task_cancel` | `{ id }` | Cancel a pending task, or stop a running one through jobs |

HTTP (`@new-harness/host-api`):

| Route | Body | Response |
|---|---|---|
| `GET /api/tasks` | — | `{ schemaVersion, available, tasks }` for the active/requested session |
| `POST /api/tasks` | `{ title, instruction, kind? }` | `{ task }` in `pending` |
| `POST /api/tasks/:id/start` | — | `{ task }` in `running`; 409 on an invalid transition, 404 when unknown |
| `POST /api/tasks/:id/retry` | — | `{ task }` with `attempts + 1` |
| `POST /api/tasks/:id/cancel` | — | `{ task }` in `cancelled` |

CLI: `new-harness tasks [<id>] [--session <id>] [--json] [--home] [--profile]` reads the journal directly and prints the list, one task's history, or JSON. It is read-only: a standalone process owns no live jobs, so start/retry/cancel stay on the tools/API.

## Understand the implementation

The journal is append-only: each line is `{ type, at, task }` where `task` is the **complete** snapshot after the transition. `type` is one of `task/created`, `task/started`, `task/retried`, `task/finished`, `task/interrupted`, `task/cancelled`. Reading replays the file and keeps the last snapshot per id, so a state is always the latest durable fact; a malformed line throws with the file and line number instead of being skipped, and a failed journal write fails the operation rather than silently keeping only the in-memory state.

Startup is where restart safety lives. The first `TaskService` created for a home in a process loads the journal and rewrites every `running` task as `interrupted` with `process restarted before the job finished; not retried` (its running attempt gets an `endedAt`), appending the transition so the next process sees the same fact. No job is submitted during this pass. Within one process, all harnesses sharing the same home reuse one store (reference-counted in a module map), so the Web host keeping several session harnesses open does not mistake another session's live task for an interrupted one; the store is released when the last harness on that home goes away.

`start` and `retry` share one path: validate state and ownership, call `jobs.start({ kind: 'shell', label, owner, tool, run })`, append the new `running` snapshot with the attempt record and job id, then map the job id to the task. The producer passes the instruction to `ctx.shell.run({ command, cwd, signal, agent })`, so the sandbox still applies (a profile without a shell provider settles the attempt as failed); the job's output is appended to its ring and the last 500 characters become the task's result summary. Settlement arrives through the `jobs/settled` event: `completed` becomes `completed`, `failed` becomes `failed`, and `killed` becomes `cancelled` when this task was the one being cancelled, otherwise `interrupted`. A job that settles before the mapping exists is parked in a small early-settlement map and applied right after the mapping, so very fast commands cannot leave a task stuck in `running`. Terminal writes for one task are serialized, and a settle for an already-terminal task is ignored.

`cancel` handles two states: a `pending` task becomes `cancelled` without ever creating a job; a `running` task goes through `jobs.kill()`, which asks the producer to abort its `AbortSignal` and waits for settlement. If the runner is gone (the harness that started it was disposed), the task is marked `interrupted` instead of pretending it can be stopped. When a harness is disposed, every task whose job it still owns is marked `interrupted` (`harness disposed before the task finished; not retried`) before the jobs row tears the process down, so the journal never claims that work continued after the process that could observe it.

## Further Exploration

- [`@new-harness/jobs`](../../jobs/jobs/README.md) — the registry tasks execute on; this package never modifies it.
- [`@new-harness/host-api`](../../host/api/README.md) — the `/api/tasks` routes and owner/session resolution.
- [`@new-harness/bundle-tools`](../../bundle/tools/README.md) — the row that mounts this package by default.

## Model Experience

### What the model sees

`task_create` returns the full task JSON; `task_list` returns one line per visible task (`<id>  <status>  kind=…  attempts=…  updated=…  <title>`); `task_start` / `task_retry` / `task_cancel` return the full task JSON after the transition. A running task returns immediately — the model polls with `task_list` instead of blocking, mirroring `job_start`. The instruction text and result summary are model-authored/derived, never injected into the system prompt.

### Token effect

One list entry is a short line; one full task is a few hundred bytes plus its instruction. Nothing is added to the normal request path: the tools only run when the model calls them, and no task state is injected into prompts.

### KV Cache effect

None. Task state never enters the prompt prefix, so it cannot move a cache boundary.

## Known Limitations and Deferred Work

- **Only `shell` tasks in v1.** `kind` is validated but no other executor exists; scheduling, dependencies, priorities, and a dispatcher are out of scope.
- **Tool starts need an approval provider.** `task_start` / `task_retry` call `ctx.approval.decide({ kind: 'command', command: instruction, cwd, tool })` before creating a job; without a provider they fail closed (`no approval provider mounted; task stays pending`), and a rejection leaves the task `pending` with no job and no side effect. The HTTP `start`/`retry` routes are explicit user operations and skip that prompt, so a deployment that exposes the API to untrusted callers still needs its own auth. The sandbox always applies because execution goes through `ctx.shell`.
- **Cancellation of a foreign harness's task is best effort.** A shared store can see the task, but `jobs.kill` only works while the harness that owns the job is alive; after its disposal the task is already marked interrupted.
- **Restart detection assumes one process per home at a time.** Two processes editing the same journal concurrently are undefined (no file lock); the journal is append-only, but neither process sees the other's in-memory transitions until it reloads.
- **Results are a 500-character tail.** The job ring still holds more, and the full output is readable through `/api/jobs/:id/output` while the job exists; the task record keeps only the summary.
- **The CLI command cannot mutate.** Start/retry/cancel need a live jobs registry; the read-only command is deliberate.
- **Dispose interrupts running tasks.** A normal harness shutdown does not keep tasks running in the background (the process is going away); this is recorded honestly instead of pretending the task completed.

## Dev Note

The package deliberately owns persistence and lifecycle only: it does not fork the jobs registry, spawn processes, or format command output. If a future executor needs a different runtime, add a kind → producer mapping rather than importing sandbox/subprocess code here.
