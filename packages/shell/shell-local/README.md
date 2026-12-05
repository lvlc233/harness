---
description: "Local shell provider: spawn with shell, merge stdout/stderr, enforce timeout and output cap."
kind: "package-reference"
---

# @new-harness/shell-local

English | [中文](README.zh.md)

## Summary

`@new-harness/shell-local` implements `ctx.shell` by spawning a command with `shell: true` in a default directory. It merges stdout/stderr, kills on timeout or abort, and truncates output at a byte cap. Approval is not part of this provider. Before spawning it must ask a sandbox (`agent.scopedSandbox` → the `sandbox` option → `ctx.sandbox`) to `prepare` the command; when no sandbox is mounted it returns exit code 126 with `sandbox unavailable: no sandbox provider mounted` instead of running the command unchecked.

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

- **No OS isolation.** The sandbox seam is a policy gate; commands can still read and write outside the default cwd once a sandbox provider allows them.
- **A sandbox provider is required.** With none mounted the provider refuses to run (`exitCode 126`); there is no "unchecked" path.
- **No environment isolation.** The child inherits the host env.
- **No PTY or stdin.**
- **No process-tree cleanup guarantee.** Killing the shell may leave grandchildren.
- **Local disk only.** Remote execution needs another provider.

## Dev Note

This provider is the reference implementation and the proof that the shell seam works: replacing it with a fake changed no tool code.
