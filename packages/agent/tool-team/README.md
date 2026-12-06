---
description: "team tool: start sibling subagents in parallel and return their results."
kind: "package-reference"
---

# @new-harness/tool-team

English | [中文](README.zh.md)

## Summary

`@new-harness/tool-team` declares the `team` tool on `ctx.tools`: it starts several child agents in parallel and returns their results. It uses `ctx.subagents.startActivation` with the calling agent as parent and disposes every activation in `finally`.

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

new TeamTools(ctx) // declares team
```

`base` mounts it when `subagents` is enabled and `team` is not `false`.

## Understand the implementation

`team` parses `{ tasks: [{ id?, prompt, label?, model?, dependsOn? }] }` and runs it in waves: every task whose dependencies are settled starts together, the wave is awaited with `Promise.all`, and dependents receive a `Dependency results:` block with `[id] content`. Output is `[n] result` in input order. It accepts `maxDepth`, forwards it to each activation, and requires `context.agent`; a missing caller is a tool error.

## Further Exploration

- [`@new-harness/subagent`](../subagent/README.md) — activation tree and disposal.
- [`@new-harness/subagent-local`](../subagent-local/README.md) — local child provider.
- [`@new-harness/tools`](../../core/tools/README.md) — tool execution context.

## Model Experience

### What the model sees

`team` fan-out results as numbered lines. Child agents see the same global/scoped tools as the parent.

### Token effect

Every child turn is billed; the parent only receives the formatted text.

### KV Cache effect

None; each child has its own record and request.

## Known Limitations and Deferred Work

- **Waves, not full-DAG parallelism.** `team` runs every ready task of a wave concurrently, but a task still waits for its whole wave.
- **Depth cap is caller-controlled.** The tool accepts `maxDepth` and forwards it to every activation; there is no extra cap inside the tool.
- **No streaming.** The tool waits for all results.
- **No cancellation of siblings on one failure.** `finally` disposes all started activations after the batch settles.
- **No per-task tools/skills.** Only model override is exposed.
- **No UI.** Results appear as tool content.

## Dev Note

The tool is orchestration only: the subagent runtime owns children, and this package owns fan-out shape.
