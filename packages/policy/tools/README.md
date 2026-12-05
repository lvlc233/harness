---
description: "Tool guards by name plus a read-only preset: allow, deny, or deny-by-default for everything not listed."
kind: "package-reference">
---

# @new-harness/tool-policy

English | [中文](README.zh.md)

## Summary

`@new-harness/tool-policy` builds `ToolGuard` functions for `ctx.tools.use()`. `createToolPolicy({ allow, deny, fallback })` checks deny first, then allow, then the fallback (default `deny`). `readOnlyToolsPolicy()` allows the read-only tool set and denies everything else, including unknown tools such as MCP tools.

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
import { readOnlyToolsPolicy } from '@new-harness/tool-policy'
import { createHarness } from '@new-harness/base'

const harness = await createHarness({ guard: readOnlyToolsPolicy() })
```

CLI:

```sh
npm run chat -- --read-only-tools
```

## Understand the implementation

A guard receives the raw `ToolCall` and the execution context. Returning `undefined` allows the call; returning `{ content, isError }` blocks it and the result goes straight to the model. Deny wins over allow; the fallback decides unlisted names. `READ_ONLY_TOOLS` is a fixed allowlist: file reads, listing, search, fetch, skill listing/loading, ask_user, and todo read/write; `write_file`, `run_command`, and unknown tools are denied.

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md) — `use(guard)` and execution.
- [`@new-harness/base`](../../bundle/base/README.md) — the `guard` option.

## Model Experience

### What the model sees

A normal tool result with `isError: true` and `blocked by policy`. The model can switch to a read-only strategy instead of retrying blindly.

### Token effect

None.

### KV Cache effect

The tool schema list is unchanged; only results differ.

## Known Limitations and Deferred Work

- **Name-based only.** No path, argument, or command inspection.
- **Fixed read-only list.** New read-only tools must be added to `READ_ONLY_TOOLS`.
- **MCP tools are denied by the read-only tool policy.** They are unknown to the preset.
- **No per-turn policy.** The guard is fixed for the harness lifetime unless the host swaps it.
- **Not a sandbox.** A permitted tool can still do whatever it is written to do.

## Dev Note

Policy is a guard, not a tool wrapper: it runs before execution, so a denied tool never receives its arguments. That keeps the decision synchronous and auditable.
