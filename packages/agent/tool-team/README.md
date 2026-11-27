---
description: "team and workflow tools: start sibling subagents in parallel or run sequential delegated steps."
kind: "package-reference"
---

# @new-harness/tool-team

English | [中文](README.zh.md)

## Summary

`@new-harness/tool-team` declares two tools on `ctx.tools`: `team` starts several child agents in parallel and returns their results, and `workflow` starts them one after another. Both use `ctx.subagents.startActivation` with the calling agent as parent and dispose every activation in `finally`.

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
import { TeamTools } from '@new-harness/tool-team'

new TeamTools(ctx) // declares team and workflow
```

`base` mounts it when `subagents` is enabled and `team` is not `false`.

## Understand the implementation

`team` parses `{ tasks: [{ prompt, label?, model? }] }`, starts all activations, awaits them with `Promise.all`, then formats `[n] result`. `workflow` parses `{ steps: string[] }`, runs one activation at a time, and disposes each before the next. Both require `context.agent`; a missing caller is a tool error.

## Further Exploration

- [`@new-harness/subagent`](../subagent/README.md) — activation tree and disposal.
- [`@new-harness/subagent-local`](../subagent-local/README.md) — local child provider.
- [`@new-harness/tools`](../../core/tools/README.md) — tool execution context.

## Model Experience

### What the model sees

`team` fan-out results or `workflow` step results as numbered lines. Child agents see the same global/scoped tools as the parent.

### Token effect

Every child turn is billed; the parent only receives the formatted text.

### KV Cache effect

None; each child has its own record and request.

## Known Limitations and Deferred Work

- **Dependency graph is sequential.** dependsOn is topologically ordered and executed one step at a time, not in parallel.
- **No team-level depth cap.** `maxDepth` is not passed by these tools.
- **No streaming.** The tool waits for all results.
- **No cancellation of siblings on one failure.** `finally` disposes all started activations after the batch settles.
- **No per-task tools/skills.** Only model override is exposed.
- **No UI.** Results appear as tool content.

## Dev Note

These tools are orchestration only: the subagent runtime owns children, and this package owns fan-out/sequence shape.
