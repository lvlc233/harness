---
description: "The ask_user tool: the agent asks the human a question through a host-provided ask function; the tool never reads a terminal itself."
kind: "package-reference"
---

# @new-harness/tool-ask-user

English | [中文](README.zh.md)

## Summary

`@new-harness/tool-ask-user` registers `ask_user` through `mountAskUserTool(ctx, { ask })`. The model supplies `{ question, options? }`; the tool passes them to the host's `ask` function and returns the answer as text. The tool owns no terminal, timeout, or UI; CLI, Web, and tests each provide their own `ask`.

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
import { mountAskUserTool } from '@new-harness/tool-ask-user'

const ctx = new Context()
await ctx.use(ToolRegistry)
mountAskUserTool(ctx, {
  ask: async ({ question, options }) => promptUser(question, options),
})
```

The model calls `ask_user { question, options? }`.

## Understand the implementation

`question` must be a non-empty string; `options` must be an array of strings. The request is passed unchanged to `ask`. An empty or whitespace answer becomes `(empty answer)` so the model does not receive an empty tool message. Invalid input becomes an `isError` result through the tools registry.

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md) — declaration and execution.
- [`@new-harness/base`](../../bundle/base/README.md) — mounts this tool when `ask` is provided.
- [`@new-harness/cli`](../../../apps/cli/README.md) — implements `ask` with a terminal prompt.

## Model Experience

### What the model sees

One tool with a question and optional choices. The result is the user's answer text, or `(empty answer)`.

### Token effect

One question and one answer; no history injection.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **No timeout or cancellation.** A host that waits forever blocks the turn; the loop's cancel does not interrupt `ask` unless the host implements it.
- **Free-text answer.** `options` are shown but not enforced.
- **One user.** No multi-user routing or permissions.
- **No rich UI.** The host decides how to render; the tool only passes text.
- **No persistence of the answer.** It reaches the record only as a normal tool result.

## Dev Note

The tool is deliberately a thin call into `ask`. Keeping the interaction seam in the host means a CLI prompt, a Web dialog, and a test stub share one tool without the tool knowing which is present.
