---
description: "Load capability packages, inspect warnings and diagnose startup failures in a single-writer host."
kind: "package-reference"
---

# @new-harness/capability-runtime

English | [中文](README.zh.md)

## Summary

`hostd` uses this package to load built-in and installed capabilities, invoke actions and record activation and state changes. Clients can inspect the running host through `GET /api/capability/state`.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations](#known-limitations)
- [Dev Note](#dev-note)

## Use this package

Use `loadBundledCapabilities()` to inspect built-ins such as [notes](capabilities/notes/manifest.json). The loader locates `capabilities/` relative to the runtime package in both source checkouts and release artifacts.

```ts
import { loadBundledCapabilities } from '@new-harness/capability-runtime'

const { capabilities, warnings } = await loadBundledCapabilities()
console.log(capabilities.map(({ manifest }) => manifest.id))
console.log(warnings)
```

Each immediate subdirectory needs a `manifest.json` and a `server.mjs` that exports an `actions` object with a handler for each declared action. The optional `client.mjs` contributes to the package hash alongside the manifest and server code.

- A missing bundled directory raises `CapabilityLoadError` with code `root-unreadable` and the directory in `dir`. Use `loadCapabilities(root)` for user installations. An absent installation directory yields two empty arrays.
- A non-directory entry under either root produces an `ignored-entry` warning with an absolute `path` and a `message`.
- A broken package rejects the load. Inspect `CapabilityLoadError.dir`, `code` and `message` to locate the failure. Read errors use `root-unreadable`, `manifest-unreadable`, `server-unreadable` or `client-unreadable`. Other failures use `manifest-invalid`, `server-import-failed`, `handler-missing` or `duplicate-id`.

## Understand the implementation

`createCapabilityRuntime` combines built-ins with packages from the configured root and rejects duplicate capability IDs across both sources. For a running host, call `await connectCapabilityDaemon({ url }).state()` with its base URL. The snapshot includes `catalog` and `warnings` from both sources. Passing a record ID to `state` filters conversation entries while keeping the host-wide catalog and warnings.

One daemon holds `<home>/records/capabilities.lock` and derives state from `capabilities.jsonl` in the same directory. Recovery rebuilds state without running the recorded actions again. Await `daemon.close()` to settle previews and release the writer. When loading fails, `hostd` closes the daemon before releasing the home lease. If cleanup also fails, the resulting `AggregateError` preserves both failures.

## Further Exploration

- [Capability design](../../../docs/能力系统设计.md) covers activation, previews and state ownership.
- [Release design](../../../docs/自迭代发布设计.md) explains how startup failures affect a candidate.

## Model Experience

The [action service](../../interaction/action/README.md) lists actions whose `authority` includes `model`. It rejects actions requiring confirmation before invocation. The host exposes load warnings through its state endpoint.

## Known Limitations

Loading imports `server.mjs` in the host process. Module initialization runs during discovery, before any action is invoked.

## Dev Note

The [loader tests](tests/runtime.spec.ts) cover invalid packages and warnings. The [host lease tests](../../../apps/hostd/tests/lease.spec.ts) repair an invalid manifest and reopen the same home in the same process.
