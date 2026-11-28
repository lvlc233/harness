---
description: "Windows subprocess provider that runs commands with a low-integrity token."
kind: "package-reference"
---

# @new-harness/subprocess-windows-low

English | [中文](README.zh.md)

## Summary

`@new-harness/subprocess-windows-low` implements `ctx.subprocess` by launching each command through a PowerShell helper that duplicates the current token, sets its integrity level to Low (`S-1-16-4096`), and calls `CreateProcessAsUser` with `cmd.exe`. A low-integrity process cannot write medium/high-integrity files; reads and network access are not restricted. It is a Windows write-confinement provider, not AppContainer.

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
import { WindowsLowSubprocessProvider } from '@new-harness/subprocess-windows-low'

new WindowsLowSubprocessProvider(ctx, { root: cwd })
```

`base` selects it with `sandbox: 'windows-low'`; the CLI exposes `--sandbox windows-low`.

## Understand the implementation

`spawn` starts `powershell.exe -File launch.ps1 -EncodedCommand <base64> -Cwd <path>`. The helper writes the command to a temporary `.cmd`, duplicates the process token, applies a Low mandatory label, and starts `cmd /d /s /c` with inherited std handles. stdout/stderr flow back through the helper's pipes; the helper exits with the child's exit code. A launch failure exits `126` with a stage message on stderr.

The matching `sandbox-windows-low` labels the workspace root Low so the child can write there. Without that label, every write to a normal medium directory is denied.

## Further Exploration

- [`@new-harness/subprocess`](../subprocess/README.md) — the seam definition.
- [`@new-harness/sandbox-windows-low`](../../sandbox/windows-low/README.md) — labels the writable root.
- [`@new-harness/shell-local`](../../shell/shell-local/README.md) — timeout/output caps on top.

## Model Experience

### What the model sees

`run_command` works normally inside the low-labeled workspace. A write outside it fails with `Access is denied`; file tools still run in the host process and are not confined by this provider.

### Token effect

An `Access is denied` tool result is ordinary tool output.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Write confinement only.** Low integrity does not stop reads outside the workspace, network access, or running arbitrary programs.
- **Not AppContainer.** No per-app SID, no capability model, no network isolation.
- **Windows + PowerShell required.** The helper compiles C# with `Add-Type` on every launch; first-call latency is noticeable.
- **Elevation may be required.** Tested with an elevated host; token duplication can fail on restricted accounts (stage 5).
- **Kill may orphan the child.** Killing the helper does not reliably terminate the low process tree.
- **One command per helper.** No PTY, stdin forwarding, or persistent process.
- **`windowsHide` only.** No desktop isolation.

## Dev Note

This exists to make "sandbox" a real OS boundary rather than a string denylist. It is deliberately narrow: if you need read or network isolation, this provider is the wrong tool.
