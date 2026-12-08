---
description: "The independent local hostd that owns one home's record log, sessions and capability daemon; Web/TUI are clients."
kind: "application-reference"
---

# @new-harness/hostd

English | [中文](README.zh.md)

## Summary

`hostd` is the long-lived host process for one harness home. It owns the append-only record log, session views and the capability daemon. Browser and terminal shells connect to it; they do not create a second host.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Failure paths](#failure-paths)
- [Known Limitations](#known-limitations)

<a id="use-this-package"></a>
## Use this package

```text
npx tsx apps/hostd/src/bin.ts --home <home> --port 4391
```

The process writes `<home>/records/daemon.json` for discovery and refuses to start when another live hostd owns the same home.

<a id="understand-the-implementation"></a>
## Understand the implementation

- One writer per home: a pid lock is taken at startup; a live owner causes a clear refusal.
- Startup folds `records/capabilities.jsonl`; a corrupt record fails startup. A trailing half line is repaired atomically.
- Capability preview/keep/cancel/confirm/state/action are record events; `session` is a view, not the storage unit.
- Web (`apps/web`) is a static shell and proxy; TUI connects directly. Discovery is `<home>/records/daemon.json`.
- Keep and confirm require a one-time gesture token bound to record/activation/action/args; `--yes` cannot create it.

<a id="failure-paths"></a>
## Failure paths

- Another live hostd: startup refuses with the owning pid.
- Corrupt record: startup refuses with the record path and event position.
- Host down: Web API returns 503; TUI reports `daemon-unavailable`; neither starts a second writer.
- Stale gesture token: 403; replay or changed binding fails.

<a id="known-limitations"></a>
## Known Limitations

- Windows-only OS-level network isolation for capability handlers; other platforms deny writes/reads/spawn but cannot block network at the OS level.
- App shell does not exist.
