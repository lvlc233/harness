---
description: "Tasks page: durable tasks (persistent, journaled, with attempt history) and background jobs (process-local) as two distinct objects, with real start/retry/cancel, output and empty/error states"
kind: "package-reference"
---

# @new-harness/client-ui-tasks

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-tasks` provides `TasksView`: the task page, split into two tabs because it shows two different objects. **Durable tasks** come from `GET /api/tasks` (journal at `<home>/tasks/tasks.jsonl`): they survive restarts, carry attempt history and support `POST /api/tasks/<id>/start|retry|cancel`. **Background jobs** come from `GET /api/jobs` (live registry plus history folded from the session record): they only live in the host process, the output ring is lost on restart, and only a live running job can be stopped. Both lists poll every 2 seconds. Empty, loading, read-failure and `available: false` states are real — there are no seeded tasks or demo automations. It exports the lazy `TasksView` and the `tasks` stage row.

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
import { TasksView, manifest } from '@new-harness/client-ui-tasks'

// manifest = { id: 'tasks', slot: 'stage', title: '任务', component: TasksView }
```

## Understand the implementation

`TasksPanel` is the presentational half: it takes both lists, their loading/error state, `tasksAvailable`, a busy key and callbacks as props, and owns only the tab, the expanded task and the output dialog. `TasksView` is the container: durable tasks come from the `client-ui-core` runtime (`listTasks`, `startTask`, `retryTask`, `cancelTask`), jobs from the store (`refreshJobs`, `killJob`, `readJobOutput`), and it polls both every 2 seconds and on active-session change.

The durable-task tab is the default. Each row shows title, status, kind, attempts, the current job id and an expandable detail block with the instruction, error/result and the full attempt history. Actions follow the server's legal transitions: `pending` offers start and cancel, `running` offers cancel, `failed`/`interrupted`/`cancelled` offer retry, `completed` offers nothing. A rejected transition (409) is shown inline and as an error toast; it never becomes a success message. `available: false` is rendered as “this harness mounts no durable task library”, not as an empty list.

The jobs tab keeps the old background-process view: status, output bytes, start time and duration, an output dialog (`GET /api/jobs/<id>/output`, which does not consume the model cursor), stop for live running jobs and CSV export. History-only rows show the lifecycle facts from the session record and the host-provided `unavailable` reason instead of fabricated output.

## Further Exploration

- [`apps/client` rows](../../../apps/client/src/ui/rows.ts) — how default rows are resolved and overridden.
- [`apps/client` App](../../../apps/client/src/app/App.tsx) — where the slots are rendered.
- [`@new-harness/client-ui-core`](../core/README.md) — shared state and types.
- [`@new-harness/host-api`](../../host/api/README.md) — the `/api/tasks` and `/api/jobs` contracts.
- [`@new-harness/tasks`](../../tasks/tasks/README.md) — task journal and lifecycle semantics.

## Model Experience

### What the model sees

Nothing. This package only renders browser UI and adds no text to the model context.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Polling, not push.** The host has no session-wide push channel, so both lists refresh every 2 seconds; a settlement can appear up to one poll interval late.
- **No task creation form.** Tasks are created by the model (`task_create`) or the API; this page operates existing rows only.
- **v1 tasks are shell only.** The page renders `kind` as reported; no other executor exists.
- **History jobs have no output.** A restart loses the output rings, so the dialog reports `unavailable`; only lifecycle facts remain in the session record.
- **Kill is best effort for a foreign harness.** Stopping a job owned by a disposed harness ends as `interrupted`, not `cancelled`.

## Dev Note

The files were moved from `apps/client/src/features/tasks` earlier. F3 renamed the page's object model: the old single “jobs” list became a durable-task tab plus a background-process tab, because calling both “任务” hid the fact that only one of them survives a restart. The presentational panel was extracted so the two-object contract is testable without the store or the network.
