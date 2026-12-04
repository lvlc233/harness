---
description: "Shell service definition (ctx.shell): execute a command and return exit code, signal, and bounded output."
kind: "package-reference"
---

# @new-harness/shell

English | [中文](README.zh.md)

## Summary

`@new-harness/shell` declares the `ctx.shell` service with a single `run(request)` method. It performs no spawning and no approval. Providers decide whether commands run locally, in a sandbox, over SSH, or in a fake; the consumer (the `run_command` tool) decides who may run what.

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
import { ShellService } from '@new-harness/shell'

class FakeShell extends ShellService {
  async run(request) {
    return { exitCode: 0, signal: null, output: `ran ${request.command}`, truncated: false, timedOut: false }
  }
}
```

## Understand the implementation

`ShellRequest` carries `command`, optional `cwd`, `timeoutMs`, `maxOutputBytes`, and an `AbortSignal`. `ShellResult` carries `exitCode`, `signal`, merged `output`, `truncated`, and `timedOut`. A provider enforces its own hard limits and may narrow the request. Non-zero exits are normal results, not thrown errors.

## Further Exploration

- [`@new-harness/shell-local`](../shell-local/README.md) — the local spawn provider.
- [`@new-harness/tool-shell`](../tool-shell/README.md) — approval and formatting.
- [`@new-harness/jobs`](../../jobs/jobs/README.md) — background execution, still provider-independent for now.

## Model Experience

### What the model sees

Nothing directly; it sees `run_command`. Swapping the provider changes where the command runs, not the tool schema.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **One method.** No interactive stdin, PTY, streaming, or job control.
- **No environment control.** Providers inherit or choose their own env.
- **No shell abstraction.** The command is a string interpreted by the provider.
- **Approval is not here.** A provider cannot enforce policy; the consumer must.
- **Sandbox is a separate seam.** `ctx.shell` has no sandbox capability; providers are asked to `prepare` the command before spawn (`shell-local` refuses to run without one), and the sandbox provider is mounted separately.

## Dev Note

This is the second seam after `ctx.fs`. The point is the same: `tool-shell` should not own process spawning, so a sandbox or remote shell becomes a provider swap rather than a tool rewrite.
