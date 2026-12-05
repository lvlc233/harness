---
description: "Windows sandbox providers: the low-integrity/ACL OS runner (workspace-write/read-only, partial enforcement) and the legacy label-at-mount provider."
kind: "package-reference"
---

# @new-harness/sandbox-windows-low

English | [中文](README.zh.md)

## Summary

This package ships two Windows sandbox providers. `WindowsOsSandboxProvider` is the OS-level one: `workspace-write` has the runner label the workspace and a private temp directory Low integrity and then starts the command under a low-integrity token, while `read-only` labels nothing so a low token cannot write ordinary files (including the workspace). The command is wrapped as `powershell -File sandbox-run.ps1 ...`, so existing shell/jobs consumers keep spawning with `shell: true`. Both access levels govern writes only — reads, networking and process visibility are unrestricted — so `enforcement` is honestly reported as **`partial`**. Unavailable runners, failed PowerShell/icacls probes or any Win32 failure fail closed; nothing spawns unconfined. `WindowsLowSandboxProvider` is the legacy provider: it labels the root recursively at mount time and only supports workspace-write semantics.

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

The profile `sandbox` row:

```json
{ "rows": [{ "id": "sandbox", "config": { "kind": "os", "access": "workspace-write" } }] }
```

- `kind: 'os'` + `access: 'workspace-write'`: workspace writes succeed, outside writes are denied;
- `kind: 'os'` + `access: 'read-only'`: even workspace writes are denied;
- `kind: 'os'` + `access: 'danger-full-access'`: mounts `FullAccessSandboxProvider` and runs without isolation (an explicit choice).

You can also instantiate it directly:

```text
import { WindowsOsSandboxProvider } from '@new-harness/sandbox-windows-low'

new WindowsOsSandboxProvider(ctx, { root: process.cwd(), access: 'workspace-write' })
const prepared = await ctx.sandbox.prepare({ command: 'echo hi > a.txt', cwd })
// prepared.command = powershell -NoProfile ... -File sandbox-run.ps1 -Access workspace-write ...
// prepared.enforcement = 'partial'
```

The legacy `sandbox: 'windows-low'` configuration and `WindowsLowSandboxProvider` keep their old behavior: the constructor runs `icacls <root> /setintegritylevel (OI)(CI)L`, `prepare` only accepts cwd inside the root and denies commands by substring, `enforcement` is `partial` too, and it now rejects `read-only`/`danger-full-access` requests with `SandboxUnavailableError`.

## Understand the implementation

### OS runner layers

The runner is the PowerShell script `sandbox-run.ps1`: it performs access-specific preparation on the host side, then uses C# P/Invoke to duplicate the current token into a Low Mandatory Level primary token and starts `cmd /d /s /c` through `CreateProcessAsUser`, executing a temporary `.cmd` file; stdio inherits the caller's pipes and the exit code mirrors the child.

- `workspace-write`: `icacls` labels the root and `<root>\.sandbox-tmp` `(OI)(CI)L`, and injects `TMP`/`TEMP`/`TMPDIR` pointing at the private temp directory before the command; an `icacls` failure exits 127 without spawning;
- `read-only`: creates no temp directory and labels nothing; before spawning it checks whether the root already carries a Low label and exits 127 if so (a low token could write a labeled directory, so read-only must not pretend);
- any Win32 stage failure: writes `windows-sandbox-run: <detail>` to stderr and exits 127, so the consumer sees a failure, not an unrestricted run.

`prepare` first probes PowerShell (`exit 0`) and `icacls`, then checks cwd/deny; a failed probe throws `SandboxUnavailableError` (`SANDBOX_UNAVAILABLE`) and nothing spawns.

### Why partial

The low-integrity token / ACL only cross-checks **writes**: reads, networking and process visibility stay open, and `read-only` relies on "the workspace has no Low label" rather than an independent write-restricting token. Those gaps are exactly why `enforcement` is `partial`, and both the README and the provider report it.

### Labeling is a persistent side effect

The Low label applied by `workspace-write` is a persistent security-descriptor change; disposing the provider does not revoke it, and afterwards any low-integrity process of the same user on the same volume can write that directory. Switching an already-labeled root to `read-only` fails closed (both the runner and `prepare` check), so use a fresh workspace or stay in `workspace-write`.

## Further Exploration

- [`@new-harness/sandbox`](../sandbox/README.md) — access levels, enforcement, and the `SANDBOX_UNAVAILABLE` vocabulary.
- [`@new-harness/sandbox-local`](../sandbox-local/README.md) — Linux/macOS OS providers and full-access.
- [`@new-harness/subprocess-windows-low`](../../subprocess/windows-low/README.md) — the low-integrity token spawner underneath.

## Model Experience

### What the model sees

A denied write produces an ordinary non-zero exit with Windows' "Access is denied." output; an unavailable runner produces the `SANDBOX_UNAVAILABLE` text and the command does not run. Successful calls add nothing.

### Token effect

Only failure output/error text enters history.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Partial enforcement.** Reads, networking and processes are not isolated; `read-only` is not a separate write-restricting token.
- **Low integrity is not AppContainer.** No package SID, capability token or per-session temp identity; other low-integrity processes of the same user share the workspace write permission.
- **Persistent label.** The workspace is permanently lowered to Low; switching back to `read-only` needs a clean directory.
- **CMD command, not argv.** The command runs through a temporary `.cmd` file, so it is shell semantics; quoting/escaping follow cmd rules.
- **PowerShell dependency.** The runner is hosted by `powershell.exe`; a failed probe fails closed and there is no cmd-only fallback.
- **No network/read restriction.** Stronger isolation needs a container or AppContainer approach.

## Dev Note

When no kernel-level file sandbox is available on Windows, the low-integrity token plus a Low workspace label is the smallest mechanism that really works on a local machine; it cannot govern reads or networking, which is why v1 reports `partial` from the start. The runner is a separate PowerShell file rather than inline `-Command` so the spawn command stays a single string and failures have a stable 127 signature.
