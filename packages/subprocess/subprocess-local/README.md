---
description: "Local subprocess provider backed by child_process.spawn."
kind: "package-reference"
---

# @new-harness/subprocess-local

English | [中文](README.zh.md)

## Summary

`@new-harness/subprocess-local` implements `ctx.subprocess` with `child_process.spawn`. It exposes the child's stdout/stderr, resolves `exited` on close, reports spawn errors as `{ code: null, error }`, and forwards `kill(signal)`.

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
import { LocalSubprocessProvider } from '@new-harness/subprocess-local'

new LocalSubprocessProvider(ctx)
```

## Understand the implementation

`spawn` passes args, cwd, env, `shell`, and `windowsHide`; stdio is piped. A settled guard resolves `exited` exactly once, choosing either `close` or `error`. The provider sets no timeout and caps no output; consumers do that.

## Further Exploration

- [`@new-harness/subprocess`](../subprocess/README.md) — the definition.
- [`@new-harness/shell-local`](../../shell/shell-local/README.md) — timeout and output caps.
- [`@new-harness/jobs`](../../jobs/jobs/README.md) — background jobs.

## Model Experience

### What the model sees

Nothing directly.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Local only.** No SSH, container, or sandbox.
- **No PTY.**
- **No stdin convenience.**
- **No process-tree cleanup.**
- **Inherits host environment unless env is given.**

## Dev Note

This is the default provider and the proof that shell/jobs share one process seam.
