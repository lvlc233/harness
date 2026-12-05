---
description: "Local sandbox providers: the cwd/deny policy gate, Linux bubblewrap, macOS Seatbelt, explicit full-access, and a fail-closed provider for unsupported platforms."
kind: "package-reference"
---

# @new-harness/sandbox-local

English | [中文](README.zh.md)

## Summary

`@new-harness/sandbox-local` provides the local implementations behind `ctx.sandbox`: `LocalSandboxProvider` is a pure policy gate (workspace boundary plus command-substring denial), while the OS providers use real mechanisms — Linux `bwrap`, macOS `sandbox-exec`, and `FullAccessSandboxProvider` for an explicit `danger-full-access`. `UnavailableSandboxProvider` fails closed when a platform has no OS implementation or the runner is missing. The Windows low-integrity/ACL runner lives in `@new-harness/sandbox-windows-low`.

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

The bundle picks a provider by platform when the profile's `sandbox` row uses `kind: 'os'`; you can also instantiate one directly:

```text
import { LinuxBwrapSandboxProvider, MacosSeatbeltSandboxProvider } from '@new-harness/sandbox-local'

// Linux: read-only or workspace-write
new LinuxBwrapSandboxProvider(ctx, { root: process.cwd(), access: 'workspace-write' })

// macOS: workspace-write allows the root plus a temp directory
new MacosSeatbeltSandboxProvider(ctx, { root: process.cwd(), access: 'workspace-write' })
```

`request.access` on `prepare()` can narrow the deployment default:

- with a `workspace-write` default, a single `read-only` call is allowed and yields a read-only mount/profile;
- with a `read-only` default, a wider single call throws `SandboxUnavailableError` instead of quietly widening;
- `danger-full-access` is only served by `FullAccessSandboxProvider`; other providers fail closed when they receive it.

Profile form:

```json
{ "rows": [{ "id": "sandbox", "config": { "kind": "os", "access": "workspace-write" } }] }
```

Linux needs bubblewrap (`bwrap` on PATH); macOS uses the system `/usr/bin/sandbox-exec`. When missing, `prepare()` throws `SANDBOX_UNAVAILABLE` and shell/jobs never spawn.

## Understand the implementation

### Linux: bubblewrap

`bwrapArguments(access, root, cwd, command)` is a pure function: it mounts the host root read-only (`--ro-bind / /`), then `/dev` and `/proc`; `workspace-write` adds `--tmpfs /tmp`, `--bind <root> <root>` and `TMPDIR=/tmp`. `read-only` binds no workspace and mounts no tmpfs, so `/tmp` is read-only too. `prepare()` returns a shell-safe `'bwrap' '--die-with-parent' ... -- /bin/sh -c '<cmd>'` command string; when the runner is missing the error names `bwrap`/Landlock.

### macOS: Seatbelt

`buildSeatbeltProfile(access, root, tempDir)` builds a `(deny default)` profile that keeps reads, processes and networking open and only allows `file-write-data` to sinks such as `/dev/null`; `workspace-write` adds `file-write*` for the root, `tempDir`, `/tmp` and `/private/tmp`. `prepare()` wraps with `sandbox-exec -p '<profile>' /bin/sh -c '<cmd>'` and fails closed when `sandbox-exec` is not executable.

### full-access and unavailable

`FullAccessSandboxProvider` only accepts `danger-full-access` (and reports `enforcement: 'full'`, because that is exactly what the access promises); a narrower request throws `SandboxUnavailableError`. `UnavailableSandboxProvider` returns the same fail-closed error on any platform and is the placeholder when the platform is unsupported, avoiding both a missing-provider refusal and a provider that pretends to allow.

## Further Exploration

- [`@new-harness/sandbox`](../sandbox/README.md) — the seam's access levels and enforcement vocabulary.
- [`@new-harness/sandbox-windows-low`](../windows-low/README.md) — the Windows OS runner.
- [`@new-harness/bundle-tools`](../../bundle/tools/README.md) — how the `sandbox` row chooses a provider from platform/config.

## Model Experience

### What the model sees

On Linux/macOS the command runs inside the OS isolation, so the model sees ordinary stdout/stderr or the error output from a denied write; when the runner is missing it sees the `SANDBOX_UNAVAILABLE` text and the command does not run.

### Token effect

No extra tokens on success; failure text stays in history until compaction.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Linux implements bwrap only, not a Landlock runner.** The missing-runner error mentions Landlock, but v1 never switches to it automatically; deployments that need a guaranteed boundary should install bwrap. Real bwrap execution only runs on Linux, so CI covers the arguments as pure functions.
- **The macOS profile limits file writes only.** Reads, networking and processes stay open; `sandbox-exec` is a deprecated API, but still an available system mechanism.
- **Windows does not use this package.** The ACL/low-integrity implementation lives in `sandbox-windows-low` and its enforcement is `partial`.
- **No escalation API.** A wider access requires the upper layer to select another provider/deployment explicitly; a single call cannot widen itself.
- **Temp-area semantics differ by platform.** Linux uses a private tmpfs; macOS allows host temp subpaths. Neither is an absolute "every write is denied" read-only.

## Dev Note

Each platform uses its real mechanism rather than dressing a policy gate as isolation. The Linux/macOS arguments and profile are pure functions so the current Windows development machine can still test them; real-spawn acceptance runs on platform CI or the matching machine.
