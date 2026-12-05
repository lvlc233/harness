---
description: "The sandbox service seam (ctx.sandbox): per-call access levels, enforcement strength, fail-closed errors, and the prepare interface that allows, wraps, or denies a command before spawning."
kind: "package-reference"
---

# @new-harness/sandbox

English | [中文](README.zh.md)

## Summary

`@new-harness/sandbox` declares `ctx.sandbox`. A provider receives one call's command, cwd and optional access (`read-only` / `workspace-write` / `danger-full-access`) before spawn and returns the command and cwd that will actually run, together with the **enforcement strength** for that call (`full` or `partial`). It can be a pure policy gate (`sandbox-local`) or return a wrapped OS-runner command (the Windows restricted-token runner, Linux `bwrap`, macOS `sandbox-exec`). When the requested access cannot be enforced it must throw `SandboxUnavailableError`: callers must fail closed and never run unconfined.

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
import { SandboxDeniedError, SandboxService, SandboxUnavailableError } from '@new-harness/sandbox'

class DenyRm extends SandboxService {
  async prepare(request) {
    if (request.command.includes('rm ')) throw new SandboxDeniedError('rm is not allowed')
    return { command: request.command, cwd: request.cwd, access: request.access ?? 'workspace-write', enforcement: 'partial' }
  }
}
```

Access levels:

| Access level | Effect |
|---|---|
| `read-only` | deny writes (except required sinks) |
| `workspace-write` | only the workspace root and provider-defined temp area are writable |
| `danger-full-access` | no isolation; spawn directly |

`SandboxPrepared.access` / `enforcement` are optional so older providers keep working; OS providers should report them honestly. `enforcement: 'partial'` means the access level's promised file operations are only partially governed (the Windows ACL / low-integrity tier), and consumers that need an absolute boundary may reject it.

## Understand the implementation

`prepare` receives `{ command, cwd, access? }` and returns `{ command, cwd, access?, enforcement? }`. A policy rejection throws `SandboxDeniedError`; a capability failure throws `SandboxUnavailableError`, which carries `code: 'SANDBOX_UNAVAILABLE'` and the requested access, and names the missing runner in its message. The shell/jobs consumers turn both into a tool result that did **not** spawn: the former is `sandbox denied: ...`, the latter is the `SANDBOX_UNAVAILABLE` text.

`command` may already be a wrapped shell command: `powershell -File sandbox-run.ps1 ...` on Windows, `bwrap ... -- /bin/sh -c '<cmd>'` on Linux, `sandbox-exec -p '<profile>' /bin/sh -c '<cmd>'` on macOS. Consumers keep spawning with `shell: true` and do not need to know a runner exists.

## Further Exploration

- [`@new-harness/sandbox-local`](../sandbox-local/README.md) — policy gate, Linux bwrap, macOS Seatbelt, full-access and fail-closed providers.
- [`@new-harness/sandbox-windows-low`](../windows-low/README.md) — the Windows low-integrity/ACL runner.
- [`@new-harness/shell-local`](../../shell/shell-local/README.md) — calls the sandbox before spawning.
- [`@new-harness/preset`](../../preset/preset/README.md) — presets may provide `sandboxDeny`.

## Model Experience

### What the model sees

A policy rejection surfaces as the ordinary `sandbox denied: ...` tool result; a missing runner surfaces as `sandbox access "<access>" is requested but no sandbox backend is usable on this host; refusing to run the command unconfined. ...`. Successful calls add nothing; an entrance that needs an audit trail reads `SandboxPrepared`.

### Token effect

Only error text enters history; successful calls add no tokens.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **File access only.** Network, process, syscall, device and credential limits are not part of the seam vocabulary.
- **Enforcement is self-reported.** A provider saying `full` is displayed as `full`; there is no cross-provider independent verification, so each OS runner's known gaps belong in its own README.
- **Access levels cannot escalate across a call.** When the deployment default is narrower, a call asking for a broader access level must be rejected by the provider; escalation belongs to an explicit approval flow that deploys a new backend, never to a silent widening here.
- **One execution shape per call.** Consumers still spawn with `shell: true`; precise argv control is out of scope for v1.
- **No automatic fallback.** A missing runner is fail-closed; there is no riskier fallback.

## Dev Note

The seam grew from "policy gate before spawn" into "per-call execution plan": a provider may wrap the command in a runner or only inspect it. `enforcement` exists so that a partial mechanism such as the Windows ACL tier is not described as full isolation — READMEs and tool results must stay truthful.
