---
description: "Windows sandbox provider that labels the workspace low integrity and confines commands to it."
kind: "package-reference"
---

# @new-harness/sandbox-windows-low

English | [中文](README.zh.md)

## Summary

`@new-harness/sandbox-windows-low` implements `ctx.sandbox` for Windows. On construction it runs `icacls <root> /setintegritylevel (OI)(CI)L`, marking the workspace Low integrity; `prepare` rejects cwd outside the root and commands containing a configured `deny` substring (same semantics as `sandbox-local` — low integrity only limits writes, not reads or network, so the command gate is still needed). Combined with `subprocess-windows-low`, commands can write inside the workspace and are denied writes elsewhere. It does not restrict reads or network.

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
import { WindowsLowSandboxProvider } from '@new-harness/sandbox-windows-low'

new WindowsLowSandboxProvider(ctx, { root: cwd, deny: ['rm '], labelRoot: true })
```

`base` mounts it with `sandbox: 'windows-low'`.

## Understand the implementation

The constructor checks `process.platform === 'win32'`, resolves the root, and optionally labels it recursively with `icacls`. `prepare` resolves the requested cwd, computes `relative(root, cwd)`, and rejects paths with `..` or an absolute remainder; it then rejects commands containing any configured `deny` substring. It returns the command unchanged. Labeling is a persistent ACL side effect on the workspace — it is not reverted when the provider is disposed, and every low-integrity process on the machine can write the marked tree from then on; opt out with `labelRoot: false` when another step owns labels.

## Further Exploration

- [`@new-harness/sandbox`](../sandbox/README.md) — the seam definition.
- [`@new-harness/subprocess-windows-low`](../../subprocess/windows-low/README.md) — the matching token provider.
- [`@new-harness/shell-local`](../../shell/shell-local/README.md) — the consumer.

## Model Experience

### What the model sees

Commands run in the workspace normally; writes outside the workspace fail with `Access is denied` at the OS level. Directory validation failures surface as sandbox errors before spawn.

### Token effect

An access-denied command output or sandbox error is ordinary tool content.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Write confinement only.** Reads outside the workspace and network access are allowed. MCP/LSP/plugins and file tools are not confined.
- **Not AppContainer.** No capability SID or network policy.
- **Persistent ACL change.** `labelRoot: true` changes integrity labels under the workspace; it is not automatically reverted.
- **Recursive labeling cost.** Large workspaces take time on startup.
- **No per-command paths.** Only cwd is checked; a command can still reference other paths (writes are blocked by integrity, reads are not).
- **Windows only.**
- **Requires `icacls`.** Standard on Windows, but locked-down images may remove it.

## Dev Note

The label is the actual boundary; the cwd check only keeps the provider from pretending to sandbox an unrelated directory. Keep the two responsibilities separate.
