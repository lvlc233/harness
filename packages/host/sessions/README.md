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

`switch` serializes concurrent calls through an `opening` promise. If the target session is already open it only changes the active id; otherwise it awaits `create`, stores the harness, and marks it active. A failed create keeps the previous active harness. A target's `mode` on `switch` is a creation choice, not a hot switch: asking an already-open session for a different mode through `switch` throws. Runtime mode changes go through `switchMode(sessionId, mode)`: it disposes the open harness and recreates it with the same session id and the new mode, so the session's data continues while the capability organization changes. When the target mode is the mode the session already has, no harness is recreated, but the `commit` callback still runs — metadata such as a pin is its own fact and must not be dropped just because the mode did not change. The caller must ensure no turn is running. `get(id)` returns an open harness without changing active. `active` throws when nothing is open. The host never lists or resumes sessions itself; the host-specific factory decides how `sessionId` maps to storage.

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
- **No cache.** Reopening a session builds a fresh harness.
- **No failure recovery.** A failed create leaves the host empty.

## Dev Note

This package exists so multi-session behavior is not reimplemented inside the Web server. It keeps opened harnesses alive so switching back does not rebuild history.
