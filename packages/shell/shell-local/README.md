---
description: "Local shell provider: spawn with shell, merge stdout/stderr, enforce timeout and output cap."
kind: "package-reference"
---

# @new-harness/shell-local

English | [中文](README.zh.md)

## Summary

`@new-harness/shell-local` implements `ctx.shell` by spawning a command with `shell: true` in a default directory. It merges stdout/stderr, kills on timeout or abort, and truncates output at a byte cap. Approval and path policy are not part of this provider.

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
import { LocalShellProvider } from '@new-harness/shell-local'

new LocalShellProvider(ctx, { cwd: process.cwd(), timeoutMs: 120_000 })
```

## Understand the implementation

The constructor resolves the default cwd and bounds. `run` validates the command, clamps requested timeout/output to the provider's limits, spawns with pipes, and appends chunks until the output cap; further chunks are dropped and `truncated` is set. A timer kills the child and sets `timedOut`; an abort signal kills it too. `close` resolves the result; spawn errors become output text with a null exit code.

## Further Exploration

- [`@new-harness/shell`](../shell/README.md) — the service definition.
- [`@new-harness/tool-shell`](../tool-shell/README.md) — the consumer.
- [`@new-harness/base`](../../bundle/base/README.md) — mounts this provider.

## Model Experience

### What the model sees

Nothing directly; output comes back through `run_command`.

### Token effect

Bounded by the output cap.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **No sandbox.** Commands can read and write outside the default cwd.
- **No environment isolation.** The child inherits the host env.
- **No PTY or stdin.**
- **No process-tree cleanup guarantee.** Killing the shell may leave grandchildren.
- **Local disk only.** Remote execution needs another provider.

## Dev Note

This provider is the reference implementation and the proof that the shell seam works: replacing it with a fake changed no tool code.
