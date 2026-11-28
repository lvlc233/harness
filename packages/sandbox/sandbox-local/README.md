---
description: "Local sandbox policy provider: confine cwd to a root and deny commands by substring."
kind: "package-reference"
---

# @new-harness/sandbox-local

English | [中文](README.zh.md)

## Summary

`@new-harness/sandbox-local` is a policy provider for `ctx.sandbox`: it rejects a cwd outside its root and rejects commands containing configured substrings. It does not isolate the process. Its purpose is to prove the sandbox seam with a real provider and to give a mode a policy hook (`sandboxDeny`).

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
import { LocalSandboxProvider } from '@new-harness/sandbox-local'

new LocalSandboxProvider(ctx, { root: process.cwd(), deny: ['rm ', 'del '] })
```

In a preset:

```yaml
sandboxDeny: ["rm ", "del "]
```

## Understand the implementation

`prepare` resolves the requested cwd, requires it to equal the root or sit below it, then scans the command for each non-empty deny substring. The first match throws `SandboxDeniedError`; otherwise the command and resolved cwd are returned unchanged. The provider keeps no state and never spawns.

## Further Exploration

- [`@new-harness/sandbox`](../sandbox/README.md) — the service definition.
- [`@new-harness/shell-local`](../../shell/shell-local/README.md) — the consumer that calls `prepare`.
- [`@new-harness/preset`](../../preset/preset/README.md) — `sandboxDeny` field.

## Model Experience

### What the model sees

A `run_command` result with exit 126 and `sandbox denied: ...` when blocked. It can choose another command; nothing is executed.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Substring checks are weak.** Case changes, quoting, and shell syntax can evade them.
- **No path arguments are inspected.** Only cwd is confined.
- **No subprocess or filesystem isolation.**
- **No OS backend.**
- **Deny list is static per harness.**

## Dev Note

The provider is deliberately simple and honest: it demonstrates the seam and the shape a real backend would fill. It is not marketed as a security boundary.
