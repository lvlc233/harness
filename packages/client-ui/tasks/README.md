---
description: "Tasks page: background jobs visible to the current session, with real status, an output dialog, stopping and CSV export."
kind: "package-reference"
---

# @new-harness/client-ui-tasks

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-tasks` provides `TasksView`: the background jobs visible to the current session. Data comes only from `GET /api/jobs` (live rows plus history folded from the session record) and the page refreshes every 2 seconds; each row shows status, output bytes, start time and duration, and a running job can open its output (`GET /api/jobs/<id>/output`, which never consumes the model cursor) or be stopped. Empty, load-failure and missing-settlement (`unknown`) states are all real — there are no seeded jobs or demo automations. It exports the lazy `TasksView` and the `tasks` stage row.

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

// manifest = { id: 'tasks', slot: 'stage', title: 'Tasks', component: TasksView }
```

## Understand the implementation

The lazy wrapper keeps the view in its own chunk while the host suspends around stage rows. Override files replace or disable the component through the `tasks` row id.

The page only reads the store: `jobs`, `jobsError`, `jobsLoaded` and `refreshJobs()` / `killJob()` / `readJobOutput()` all come from the `client-ui-core` store, whose data comes from the three `/api/jobs*` endpoints. It fetches once on mount and then polls every 2 seconds (`setInterval`, cleared on unmount); switching the active session triggers a refetch. The metric cards (running / completed / failed-or-stopped / output bytes) come from the real rows, and the CSV export writes the current page data without uploading anything.

The output dialog requests `readJobOutput(id, 0)` on demand: live jobs show retained output plus the number of bytes dropped by the ring; history rows show the host-provided `unavailable` reason instead of fabricated content.

## Further Exploration

- [`apps/client` rows](../../../apps/client/src/ui/rows.ts) — how default rows are resolved and overridden.
- [`apps/client` App](../../../apps/client/src/app/App.tsx) — where the slots are rendered.
- [`@new-harness/client-ui-core`](../core/README.md) — shared state and types.
- [`@new-harness/host-api`](../../host/api/README.md) — the `/api/jobs` contract.

## Model Experience

### What the model sees

Nothing. This package only renders browser UI and adds no text to the model context.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Polling, not push.** The host has no session-wide push channel, so the page fetches `/api/jobs` every 2 seconds; a settlement can appear up to one poll interval late.
- **History has no output.** A restart loses the output rings, so the dialog honestly reports `unavailable`; only lifecycle facts remain in the session record.
- **Only running jobs can be stopped.** History rows have no stop button; a failed stop falls back to a refresh and surfaces the host error as a toast.
- Export writes a text file through the download helper and uploads nothing.

## Dev Note

The files were moved from `apps/client/src/features/tasks` with only import paths changed; the lazy entry now lives in `src/index.ts`. A4 removed the demo task data and the subagent/automation demo tabs, leaving a single tasks page backed by the real `/api/jobs`.
