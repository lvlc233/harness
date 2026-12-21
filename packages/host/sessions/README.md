---
description: "Manage the active harness for a host: open, switch, and dispose sessions."
kind: "package-reference"
---

# @new-harness/host-sessions

English | [中文](README.zh.md)

## Summary

`@new-harness/host-sessions` owns the active `Harness` for a host. `SessionHost` accepts a `create(target)` factory and an optional initial harness; `switch()` reuses an already-open session or opens a new one; `dispose()` releases every open harness. A target may carry a `mode` (Agent mode id) that the factory applies when it creates the session. It has no HTTP, UI, or composition logic.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations](#known-limitations)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

```text
import { SessionHost } from '@new-harness/host-sessions'

const host = new SessionHost({
  initial,
  create: (target) => createHarness(target),
})
await host.switch('other')
host.active.sessionId
await host.dispose()
```

## Understand the implementation

`switch` and `remove` run in the same queue. Switching reuses an open harness or awaits `create` before making the result active. `remove(id)` takes the harness out of the table and awaits disposal. Removing the active one first selects another open harness or creates a fresh session if it was the only one open. A failed creation leaves the previous harness active. The caller checks that the target is idle and handles file deletion.

`switch` rejects a different mode for an open session. `switchMode(sessionId, mode)` prepares the replacement, runs `commit` before activation and then disposes the previous harness. With an unchanged mode it still runs `commit` to persist changes such as a pin. `get(id)` reads an open harness without changing the selection. `active` throws when nothing is open. The host-specific factory maps `sessionId` to storage.

## Further Exploration

- [`@new-harness/host-api`](../api/README.md) — uses a harness getter and a switch callback.
- [`apps/web`](../../../apps/web/README.md) — wires `SessionHost` to `POST /api/session`.
- [`@new-harness/base`](../../bundle/base/README.md) — the harness factory.

## Model Experience

### What the model sees

Nothing; switching replaces the harness and its session, so a new turn sees the new history.

### Token effect

Each session has its own model history and compaction budget.

### KV Cache effect

Switching changes the system prompt and history, so the prefix changes.

## Known Limitations

- **One active id.** Many harnesses can be open; only one is `active` for the single-active API.
- **Switching does not cancel turns.** In-flight work must be rejected by the caller; the API's `x-session-id` header selects the harness but does not cancel its runs.
- **No session metadata.** Listing belongs to persistence/API.

## Dev Note

This package exists so multi-session behavior is not reimplemented inside the Web server. It keeps opened harnesses alive so switching back does not rebuild history.
