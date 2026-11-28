---
description: "Persistent single goal with steps: goal_set, goal_status, goal_step, goal_clear stored in <home>/goal.json."
kind: "package-reference"
---

# @new-harness/goal

English | [中文](README.zh.md)

## Summary

`@new-harness/goal` keeps one current goal and its ordered steps in `<home>/goal.json`. Four tools replace, display, update, and clear it. Steps are addressed by 1-based index. The package maintains state only; it does not drive turns or continue work automatically.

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
import { loadGoal, mountGoalTools } from '@new-harness/goal'

mountGoalTools(ctx, { home })
await loadGoal(home)
```

- `goal_set { objective, steps? }` — replace the goal, all steps start open;
- `goal_status {}` — text summary;
- `goal_step { index, done? }` — mark one step;
- `goal_clear {}` — delete the file.

## Understand the implementation

State is a `JsonStore` over `<home>/goal.json`, so writes are atomic. `goal_set` keeps the original `createdAt` when replacing an existing goal and resets step completion. `goal_step` validates the 1-based index and defaults `done` to true. `goal_clear` unlinks the file and tolerates absence. Formatting is a compact numbered checklist.

## Further Exploration

- [`@new-harness/storage`](../../storage/storage/README.md) — atomic JSON writes.
- [`@new-harness/todo`](../../todo/tool-todo/README.md) — per-turn todo list, a lighter mechanism.

## Model Experience

### What the model sees

Four tools and a checklist. It can set a plan, tick steps, and reread status across turns and sessions.

### Token effect

The goal is not injected automatically; the model must call `goal_status` to see it. Tool results are small.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **One goal.** No goal history, queue, or multiple projects.
- **Not in the system prompt.** The model can forget to check it.
- **No automatic continuation.** Marking a step does not trigger work.
- **No ownership.** Any session using the same home shares the file.
- **Text steps only.** No estimates, dependencies, or assignees.

## Dev Note

Goal is host state, not agent state: it survives sessions because the file survives, and it stays out of the loop so the loop remains policy-free.
