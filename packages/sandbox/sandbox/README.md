---
description: "Sandbox service definition (ctx.sandbox): prepare, rewrite, or deny a command before spawning; a policy seam, not OS isolation."
kind: "package-reference"
---

# @new-harness/sandbox

English | [中文](README.zh.md)

## Summary

`@new-harness/sandbox` declares `ctx.sandbox`. Its single `prepare(request)` method lets a provider allow a command, rewrite its command or cwd, or throw `SandboxDeniedError`. It runs before a shell provider spawns. This is a policy seam: an implementation may add OS confinement later, but this package does not provide it.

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
import { SandboxDeniedError, SandboxService } from '@new-harness/sandbox'

class DenyRm extends SandboxService {
  async prepare(request) {
    if (request.command.includes('rm ')) throw new SandboxDeniedError('rm is not allowed')
    return { command: request.command, cwd: request.cwd }
  }
}
```

## Understand the implementation

`prepare` receives the command string and resolved cwd and returns the command/cwd the shell should actually run. A denial throws; the shell provider converts it to a result with exit code 126 and `sandbox denied: ...`, so the tool pipeline still reports an error to the model. The service holds no state and performs no I/O.

## Further Exploration

- [`@new-harness/sandbox-local`](../sandbox-local/README.md) — root confinement plus substring deny.
- [`@new-harness/shell-local`](../../shell/shell-local/README.md) — calls the sandbox before spawning.
- [`@new-harness/preset`](../../preset/preset/README.md) — a mode can supply `sandboxDeny`.

## Model Experience

### What the model sees

A normal tool result with `sandbox denied: ...` when a command is rejected. On an allowed command it sees nothing.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Not isolation.** A policy provider cannot stop `cd ..`, absolute paths, or child processes on its own.
- **No filesystem enforcement.** The `ctx.fs` provider is separate.
- **No resource limits.** CPU, memory, and network are out of scope.
- **No capability negotiation.** Providers cannot declare which checks they perform.
- **No container or AppContainer backend.** The seam is a policy gate; `windows-low` adds CLI integrity labeling, but AppContainer/container isolation remains future work.

## Dev Note

The seam exists so a real sandbox can be added without touching the shell tool. Calling it a policy gate keeps the current claim honest.
