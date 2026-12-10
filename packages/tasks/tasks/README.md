---
description: "Durable task library across restarts: the ctx.tasks journal under <home>/tasks, pending/running/completed/failed/interrupted/cancelled records with attempt history, execution through ctx.jobs, the task_create/task_list/task_start/task_retry/task_cancel tools, the /api/tasks routes, and the CLI tasks command."
kind: "package-reference"
---

# @new-harness/tasks

English | [中文](README.zh.md)

## Summary

`@new-harness/tasks` provides `ctx.tasks`, a durable task library stored in `<home>/tasks/tasks.jsonl`. A task has an id, a kind (currently `shell` only), a one-line title, the instruction to run, a status (`pending` / `running` / `completed` / `failed` / `interrupted` / `cancelled`), an `attempts` counter, the full attempt history, an owning session, timestamps, and the last error / result summary. The durable task is the product object; a job is **one attempt** of it, and `/api/jobs` is the attempt-level view of the same execution. Creation writes `pending`; `task_start` runs it through the existing `ctx.jobs` registry and records the job id; the job's settlement writes `completed` / `failed` back; a process restart marks every still-`running` task `interrupted` with an explicit reason and **never re-runs it**; only `task_retry` starts a new attempt (`attempts + 1`) while keeping the old records. The same library is reachable through five model tools, the `/api/tasks` HTTP routes, and the read-only CLI `tasks` command. The **tool path** asks `ctx.approval` before starting or retrying (same semantics as `job_start`: a missing provider is a denial); the HTTP `start`/`retry` routes are explicit user actions and do not ask again.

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
const loaded = ctx.tasks.listLoaded(sessionId)        // sync snapshot; mountTaskTools() already awaited ready()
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

The journal is append-only: each line is `{ type, at, task }` where `task` is the **complete** snapshot after the transition. `type` is one of `task/created`, `task/started`, `task/retried`, `task/finished`, `task/interrupted`, `task/cancelled`. Reading replays the file and keeps the last snapshot per id, so a state is always the latest durable fact; a malformed line throws with the file and line number instead of being skipped, and a failed journal write fails the operation rather than silently keeping only the in-memory state. There is one format version: an unreadable or malformed journal fails the operation, and no legacy format is migrated or reinterpreted.

Every write transition takes the journal's cross-process lock (`tasks.jsonl.lock`), merges the latest on-disk snapshots into memory, and only then appends its line. Two processes therefore cannot overwrite each other's in-memory transitions, and a process never decides a transition from a stale snapshot. Live processes announce themselves in `<home>/tasks/owners/<pid>.json`; the restart-interrupt pass only runs when no other process on that home is alive, so a second process (for example a Web host plus a CLI) does not mark the first process's running attempt `interrupted`. The restart pass also skips tasks that still have a local runner, so a settlement that is being persisted is never mistaken for a crash leftover.

Startup is where restart safety lives. The first `TaskService` created for a home in a process loads the journal and, when no live peer exists, rewrites every `running` task as `interrupted` with `process restarted before the job finished; not retried` (its running attempt gets an `endedAt`), appending the transition so the next process sees the same fact. No job is submitted during this pass. Within one process, all harnesses sharing the same home reuse one store (reference-counted in a module map), so the Web host keeping several session harnesses open does not mistake another session's live task for an interrupted one; the store is released (and its owner marker removed) when the last harness on that home goes away.

`start` and `retry` share one path: validate state and ownership under the journal lock, after the tool-path approval call `jobs.start({ kind: 'shell', label, owner, tool, run })`, then take the lock again, re-check that the task did not change meanwhile, and append the new `running` snapshot with the attempt record and job id. The record is written only after the job id exists, so a job can never outlive a failed journal write: if the second check fails or the write throws, the just-started job is killed and the task keeps its previous state. The producer passes the instruction to `ctx.shell.run({ command, cwd, signal, agent })`, so the sandbox still applies (a profile without a shell provider settles the attempt as failed); the job's output is appended to its ring and the last 500 characters become the task's result summary. Settlement arrives through the `jobs/settled` event: `completed` becomes `completed`, `failed` becomes `failed`, and `killed` becomes `cancelled` when this task was the one being cancelled, otherwise `interrupted`. A job that settles before the mapping exists is parked in a small early-settlement map and applied right after the mapping, so very fast commands cannot leave a task stuck in `running`. Terminal writes for one task are serialized, and a settle for an already-terminal task is ignored.

`cancel` handles two states: a `pending` task becomes `cancelled` without ever creating a job; a `running` task goes through `jobs.kill()`, which asks the producer to abort its `AbortSignal` and waits for settlement. If the attempt belongs to another process, this process has no runner for it and `cancel` fails with an explicit error instead of pretending to stop it or falsely marking it `interrupted`. When a harness is disposed, every task whose job it still owns is marked `interrupted` (`harness disposed before the task finished; not retried`) before the jobs row tears the process down, so the journal never claims that work continued after the process that could observe it.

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

## Known Limitations

- **Only `shell` tasks.** `kind` is validated; no other executor, scheduling, dependency, priority or dispatcher exists.
- **Tool starts need an approval provider.** `task_start` / `task_retry` call `ctx.approval.decide({ kind: 'command', command: instruction, cwd, tool })` before creating a job; without a provider they fail closed (`no approval provider mounted; task stays pending`), and a rejection leaves the task `pending` with no job and no side effect. The HTTP `start`/`retry` routes are explicit user operations and skip that prompt, so a deployment that exposes the API to untrusted callers still needs its own auth. The sandbox always applies because execution goes through `ctx.shell`.
- **Cross-harness cancellation is same-process.** A shared store can see the task and a runner from any harness in this process, but `jobs.kill` only works while that harness is alive. An attempt that belongs to another *process* cannot be cancelled here: `cancel` fails with `running in another process` and leaves the record alone.
- **Restart detection is one owner marker per live process.** With no other live process on the home, a `running` snapshot is treated as a crash leftover and rewritten `interrupted`. PID reuse is not detected, so a stale marker whose PID now belongs to an unrelated live process would defer that pass.
- **Reads do not merge the journal.** `list` / `get` answer from the process's in-memory store; a transition made by another process on the same home shows up at this store's next write. The CLI `tasks` command and `readTaskJournal()` read the file directly and are always current.
- **Every write re-reads the journal.** Merging the latest snapshots costs time proportional to the journal size; the journal is small (one line per transition) but never compacted.
- **Results are a 500-character tail.** The job ring still holds more, and the full output is readable through `/api/jobs/:id/output` while the job exists; the task record keeps only the summary.
- **The CLI command cannot mutate.** Start/retry/cancel need a live jobs registry; the read-only command is deliberate.
- **Dispose interrupts running tasks.** A normal harness shutdown does not keep tasks running in the background (the process is going away); this is recorded honestly instead of pretending the task completed.

## Dev Note

The package deliberately owns persistence and lifecycle only: it does not fork the jobs registry, spawn processes, or format command output. If a future executor needs a different runtime, add a kind → producer mapping rather than importing sandbox/subprocess code here.
