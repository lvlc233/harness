---
description: "The `run_command` shell tool: execute a command in the working directory with an approval hook (gent.scopedApproval (per-agent) or ctx.approval by default), a timeout, and bounded combined output."
kind: "package-reference"
---

# @new-harness/tool-shell

English | [中文](README.zh.md)

## Summary

`@new-harness/tool-shell` registers `run_command` through `mountShellTool(ctx, { cwd, approve })`. The tool asks the approval hook before running; a rejected command returns `isError` without executing. Commands run through the `ctx.shell` provider in the given working directory, with a default 120 s timeout and 64 KiB combined output cap. The exit code is always reported; non-zero exits and timeouts are `isError` results whose output is still visible to the model.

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
import { mountShellTool } from '@new-harness/tool-shell'

const ctx = new Context()
await ctx.use(ToolRegistry)
mountShellTool(ctx, {
  cwd: process.cwd(),
  approve: async ({ command }) => confirm(`run ${command}?`),
})
```

The model calls `run_command { command, timeoutMs? }`. Timeouts are capped by the mount's `timeoutMs`.

## Understand the implementation

Commands are spawned with `shell: true`, so pipes and quoting follow the platform shell. Approval calls are serialized so parallel tool calls cannot interleave terminal prompts. Output is combined stdout/stderr in arrival order and truncated at the byte cap with a `truncated` marker. The tool result's first line is `exit <code> [signal] [timed out, truncated]`.

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md) — declaration and execution.
- [`@new-harness/base`](../../bundle/base/README.md) — mounts this tool with the CLI's approval callback.

## Model Experience

### What the model sees

A `run_command` tool with the command line and optional timeout. The result is the exit line plus combined output; rejection is an error result.

### Token effect

Output is capped at 64 KiB by default; long logs are truncated.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Approval is the only boundary.** The command can `cd` out of `cwd` or touch absolute paths; there is no sandbox.
- **Combined output.** stdout and stderr interleave; there is no separate channel.
- **Kill is not a process tree guarantee.** Child processes may survive on some platforms.
- **Serialized approval.** Parallel tool calls wait for each other's prompts.
- **No environment control.** The command inherits the CLI process environment.

## Dev Note

The tool does not own policy: it asks `approve` and reports facts. This keeps the CLI free to implement y/n, allowlists, or a future sandbox without changing the tool.
