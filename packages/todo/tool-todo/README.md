---
description: "Todo tools for the agent: todo_write replaces the list, todo_read returns it, with pending/in_progress/completed markers."
kind: "package-reference"
---

# @new-harness/tool-todo

English | [中文](README.zh.md)

## Summary

`@new-harness/tool-todo` registers `todo_write` and `todo_read`. The list lives in memory for the current mount: `todo_write` replaces it wholesale, `todo_read` returns the same formatted text. Items are `{ content, status }` with `pending`, `in_progress`, or `completed`; at most 50 items.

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
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { mountTodoTools } from '@new-harness/tool-todo'

const ctx = new Context()
await ctx.use(ToolRegistry)
mountTodoTools(ctx)
```

Model-facing tools:

- `todo_write { todos }` — full replacement;
- `todo_read {}` — current list.

## Understand the implementation

`todo_write` validates every item, rejects empty content and unknown statuses, and caps the list at 50. The list is formatted with `[ ]`, `[~]`, `[x]` markers; an empty list prints `(empty todo list)`. The closure owns the state, so unmounting the tools drops it.

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md) — declaration and execution.
- [`@new-harness/base`](../../bundle/base/README.md) — mounts these tools by default.

## Model Experience

### What the model sees

Two tools and a compact list. Status changes are made by rewriting the whole list, not by per-item edits.

### Token effect

The list is returned on every read/write; capped at 50 items.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **In-memory only.** Resuming a session does not restore the list.
- **Whole-list replacement.** No add/remove/update operations.
- **No scheduling.** Todos are notes; nothing executes them.
- **No owner or IDs.** Two agents in one context would share the same list.
- **No UI.** The host only sees tool results.

## Dev Note

The tools are a closure over a list, not a service, because nothing else needs to read it yet. Persisting it would belong to session metadata, not to this package.
