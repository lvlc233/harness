---
description: "Local subagent provider: create a child agent with its own record, parent scope, and loop binding."
kind: "package-reference"
---

# @new-harness/subagent-local

English | [中文](README.zh.md)

## Summary

`@new-harness/subagent-local` implements `SubagentProvider` by creating a child agent with a fresh record, the parent agent's scope as its parent, the same model route, and an **Agent mode** resolved from a mode id. The mode comes from the request (`mode`) or the provider's `defaultMode`, resolved through `@new-harness/mode` (`<home>/modes/<id>.md` overrides a builtin; no id means the builtin `react`) and handed to the loop binding with its `prompt`; an unknown id fails that delegation instead of falling back. The child gets its own scopedTools view whose parent keys inherit the parent's tools; the provider returns the last assistant text as the subagent result. When `sessionPersistence` is available, the child session is written to JSONL, titled `subagent <label>` and stamped with the resolved mode id; the in-memory record is removed after flush, the file remains.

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
import { SubagentRuntime } from '@new-harness/subagent'
import { LocalSubagentProvider } from '@new-harness/subagent-local'

const subagents = new SubagentRuntime(ctx)
subagents.registerProvider(new LocalSubagentProvider(ctx, {
  route,
  home,
  root: cwd,
  defaultMode: 'react', // optional; a request's `mode` wins over it
}))
```

`base` does this when `subagents` is not `false`.

## Understand the implementation

`start` resolves the mode first (`request.mode ?? options.defaultMode ?? 'react'` → `loadMode(home, id)`), opens a child session when `sessionPersistence` is mounted (otherwise it spawns an empty in-memory record), creates an agent with `parent: scopeOf(parent.ctx)` and a loop binding carrying `{ mode, systemPrompt: mode.prompt }`, sends the prompt, and waits for idle. The result resolves with `{ childId, sessionId?, content }`; the child's dispose hook flushes persistence and removes the record from the in-memory store. The child uses the same provider route as the provider options — a mode never selects a model. `run.send` appends one more turn and returns the same result shape.

## Further Exploration

- [`@new-harness/subagent`](../subagent/README.md) — runtime and activation tree.
- [`@new-harness/tool-subagent`](../tool-subagent/README.md) — the `delegate` tool.
- [`@new-harness/tools`](../../core/tools/README.md) — scoped tools.

## Model Experience

### What the model sees

The parent calls `delegate { prompt, mode? }`; the child runs a normal loop under the resolved mode and the tool returns its final text. The child sees the same global/scoped tools as the parent, subject to the mode's organization (`chat` declares no tools).

### Token effect

One delegated prompt plus the child's full turn is added to usage; the parent only receives the final text.

### KV Cache effect

None; the child has a separate record and request.

## Known Limitations and Deferred Work

- **Parent link is caller-supplied.** The child session records `parent` only when the request carries `parentSessionId`; `delegate` passes the parent agent's `sessionId`.
- **Inherited tools only.** Child-specific tools are not registered; `scopedTools` resolves to the parent service.
- **Multi-turn is explicit.** The provider returns `send`; continue with `activation.sendAndWait` or `subagent_send`, and `subagent_stop` releases the activation.
- **No result streaming.** The parent waits for the final text.
- **No team/workflow_steps tools here.** `team`/`workflow_steps` live in `@new-harness/tool-team`, and the script `workflow` in `@new-harness/workflow`; this provider only creates, continues, and disposes one child.

## Dev Note

The provider is deliberately small: the runtime owns the tree, this class owns "how to make one local child". A remote or SDK-backed provider can replace it without touching `delegate`.
