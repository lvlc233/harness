---
description: "Subprocess service definition (ctx.subprocess): spawn a process and expose streams, exit, and kill."
kind: "package-reference"
---

# @new-harness/subprocess

English | [中文](README.zh.md)

## Summary

`@new-harness/subprocess` declares `ctx.subprocess`. `spawn(request)` returns a handle with `stdout`, `stderr`, an `exited` promise, and `kill()`. Shell execution, background jobs, and future remote or sandboxed process providers share this interface; timeout, output caps, and approvals stay with consumers.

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
import { SubprocessService } from '@new-harness/subprocess'

class Remote extends SubprocessService {
  spawn(request) { /* return streams + exited + kill */ }
}
```

## Understand the implementation

`SubprocessRequest` carries command, optional args, cwd, shell flag, and env. `SubprocessHandle` exposes Node `Readable` streams so consumers can enforce byte caps without provider-specific APIs. `exited` resolves with `{ code, signal, error? }`; a spawn failure is a result, not a thrown error. `kill` takes an optional signal.

## Further Exploration

- [`@new-harness/subprocess-local`](../subprocess-local/README.md) — local spawn provider.
- [`@new-harness/shell-local`](../../shell/shell-local/README.md) — shell consumer.
- [`@new-harness/jobs`](../../jobs/jobs/README.md) — background job consumer.

## Model Experience

### What the model sees

Nothing directly; it sees `run_command` and `job_start`, whose behavior follows the provider.

### Token effect

None at this layer.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Streams are Node `Readable`s.** Not a fully transport-neutral process API.
- **No PTY or stdin helpers.** Consumers handle stdin if needed.
- **No process-tree management.** Killing a shell may leave grandchildren.
- **The seam has no sandbox semantics.** A confined provider (`windows-low`) implements this interface; isolation lives in the provider, not in `spawn()`.
- **No exit-code normalization beyond `null`.**

## Dev Note

This seam exists so shell and jobs stop owning `child_process.spawn`. A remote or container provider can move both consumers at once.
