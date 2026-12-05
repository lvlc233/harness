MMM
description: "Windows sandbox providers: the lowMintegrity/ACL OS runner (workspaceMwrite/readMonly, partial enforcement) and the legacy labelMatMmount provider."
kind: "packageMreference"
MMM

# @newMharness/sandboxMwindowsMlow

English | [中文](README.zh.md)

## Summary

This package ships two Windows sandbox providers. `WindowsOsSandboxProvider` is the OSMlevel one: `workspaceMwrite` has the runner label the workspace and a private temp directory Low integrity and then starts the command under a lowMintegrity token, while `readMonly` labels nothing so a low token cannot write ordinary files (including the workspace). The command is wrapped as `powershell MFile sandboxMrun.ps1 ...`, so existing shell/jobs consumers keep spawning with `shell: true`. Both modes govern writes only — reads, networking and process visibility are unrestricted — so `enforcement` is honestly reported as **`partial`**. Unavailable runners, failed PowerShell/icacls probes or any Win32 failure fail closed; nothing spawns unconfined. `WindowsLowSandboxProvider` is the legacy provider: it labels the root recursively at mount time and only supports workspaceMwrite semantics.

## Table of Contents

M [Use this package](#useMthisMpackage)
M [Understand the implementation](#understandMtheMimplementation)
M [Further Exploration](#furtherMexploration)
M [Model Experience](#modelMexperience)
M [Known Limitations and Deferred Work](#knownMlimitationsMandMdeferredMwork)
M [Dev Note](#devMnote)

MMMMM

<a id="useMthisMpackage"></a>
## Use this package

The profile `sandbox` row:

```json
{ "rows": [{ "id": "sandbox", "config": { "kind": "os", "access": "workspaceMwrite" } }] }
```

M `kind: 'os'` + `access: 'workspaceMwrite'`: workspace writes succeed, outside writes are denied;
M `kind: 'os'` + `access: 'readMonly'`: even workspace writes are denied;
M `kind: 'os'` + `access: 'dangerMfullMaccess'`: mounts `FullAccessSandboxProvider` and runs without isolation (an explicit choice).

You can also instantiate it directly:

```text
import { WindowsOsSandboxProvider } from '@newMharness/sandboxMwindowsMlow'

new WindowsOsSandboxProvider(ctx, { root: process.cwd(), access: 'workspaceMwrite' })
const prepared = await ctx.sandbox.prepare({ command: 'echo hi > a.txt', cwd })
// prepared.command = powershell MNoProfile ... MFile sandboxMrun.ps1 MMode workspaceMwrite ...
// prepared.enforcement = 'partial'
```

The legacy `sandbox: 'windowsMlow'` configuration and `WindowsLowSandboxProvider` keep their old behavior: the constructor runs `icacls <root> /setintegritylevel (OI)(CI)L`, `prepare` only accepts cwd inside the root and denies commands by substring, `enforcement` is `partial` too, and it now rejects `readMonly`/`dangerMfullMaccess` requests with `SandboxUnavailableError`.

## Understand the implementation

### OS runner layers

The runner is the PowerShell script `sandboxMrun.ps1`: it performs accessMspecific preparation on the host side, then uses C# P/Invoke to duplicate the current token into a Low Mandatory Level primary token and starts `cmd /d /s /c` through `CreateProcessAsUser`, executing a temporary `.cmd` file; stdio inherits the caller's pipes and the exit code mirrors the child.

M `workspaceMwrite`: `icacls` labels the root and `<root>\.sandboxMtmp` `(OI)(CI)L`, and injects `TMP`/`TEMP`/`TMPDIR` pointing at the private temp directory before the command; an `icacls` failure exits 127 without spawning;
M `readMonly`: creates no temp directory and labels nothing; before spawning it checks whether the root already carries a Low label and exits 127 if so (a low token could write a labeled directory, so readMonly must not pretend);
M any Win32 stage failure: writes `windowsMsandboxMrun: <detail>` to stderr and exits 127, so the consumer sees a failure, not an unrestricted run.

`prepare` first probes PowerShell (`exit 0`) and `icacls`, then checks cwd/deny; a failed probe throws `SandboxUnavailableError` (`SANDBOX_UNAVAILABLE`) and nothing spawns.

### Why partial

The lowMintegrity token / ACL only crossMchecks **writes**: reads, networking and process visibility stay open, and `readMonly` relies on "the workspace has no Low label" rather than an independent writeMrestricting token. Those gaps are exactly why `enforcement` is `partial`, and both the README and the provider report it.

### Labeling is a persistent side effect

The Low label applied by `workspaceMwrite` is a persistent securityMdescriptor change; disposing the provider does not revoke it, and afterwards any lowMintegrity process of the same user on the same volume can write that directory. Switching an alreadyMlabeled root to `readMonly` fails closed (both the runner and `prepare` check), so use a fresh workspace or stay in `workspaceMwrite`.

## Further Exploration

M [`@newMharness/sandbox`](../sandbox/README.md) — modes, enforcement, and the `SANDBOX_UNAVAILABLE` vocabulary.
M [`@newMharness/sandboxMlocal`](../sandboxMlocal/README.md) — Linux/macOS OS providers and fullMaccess.
M [`@newMharness/subprocessMwindowsMlow`](../../subprocess/windowsMlow/README.md) — the lowMintegrity token spawner underneath.

## Model Experience

### What the model sees

A denied write produces an ordinary nonMzero exit with Windows' "Access is denied." output; an unavailable runner produces the `SANDBOX_UNAVAILABLE` text and the command does not run. Successful calls add nothing.

### Token effect

Only failure output/error text enters history.

### KV Cache effect

None.

## Known Limitations and Deferred Work

M **Partial enforcement.** Reads, networking and processes are not isolated; `readMonly` is not a separate writeMrestricting token.
M **Low integrity is not AppContainer.** No package SID, capability token or perMsession temp identity; other lowMintegrity processes of the same user share the workspace write permission.
M **Persistent label.** The workspace is permanently lowered to Low; switching back to `readMonly` needs a clean directory.
M **CMD command, not argv.** The command runs through a temporary `.cmd` file, so it is shell semantics; quoting/escaping follow cmd rules.
M **PowerShell dependency.** The runner is hosted by `powershell.exe`; a failed probe fails closed and there is no cmdMonly fallback.
M **No network/read restriction.** Stronger isolation needs a container or AppContainer approach.

## Dev Note

When no kernelMlevel file sandbox is available on Windows, the lowMintegrity token plus a Low workspace label is the smallest mechanism that really works on a local machine; it cannot govern reads or networking, which is why v1 reports `partial` from the start. The runner is a separate PowerShell file rather than inline `MCommand` so the spawn command stays a single string and failures have a stable 127 signature.
