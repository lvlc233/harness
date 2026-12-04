---
description: "Task queue view for the Harness workspace client"
kind: "package-reference"
---

# @new-harness/client-ui-tasks

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-tasks` holds `TasksView`: grouped tasks, status pills, progress and export actions. It exports a lazy `TasksView` and the `tasks` stage row.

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

The lazy wrapper keeps the view in its own chunk; the host suspends around the stage row. Row id `tasks` is what an override file targets to swap or disable this view.

## Further Exploration

- [`apps/client` rows](../../../apps/client/src/ui/rows.ts) — how default rows are resolved and overridden.
- [`apps/client` App](../../../apps/client/src/app/App.tsx) — where the slots are rendered.
- [`@new-harness/client-ui-core`](../core/README.md) — shared state and types.

## Model Experience

### What the model sees

Nothing. This package renders browser UI only; no text reaches the model context.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Demo data only.** The task list comes from the client-side seed; the view never fetches a backend, and the rows are read-only (the header is marked `DEMO`).
- Export writes a text file through a download helper; nothing is uploaded.

## Dev Note

Moved verbatim from `apps/client/src/features/tasks`; import paths changed and the lazy entry lives in `src/index.ts` now.
