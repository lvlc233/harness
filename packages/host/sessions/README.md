---
description: "Manage the active harness for a host: open, switch, and dispose sessions."
kind: "package-reference"
---

# @new-harness/host-sessions

English | [中文](README.zh.md)

## Summary

`@new-harness/host-sessions` owns the active `Harness` for a host. `SessionHost` accepts a `create(sessionId?)` factory and an optional initial harness; `switch()` disposes the previous harness and opens another; `dispose()` releases the current one. It has no HTTP, UI, or composition logic.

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
import { SessionHost } from '@new-harness/host-sessions'

const host = new SessionHost({
  initial,
  create: (sessionId) => createHarness({ sessionId }),
})
await host.switch('other')
host.active.sessionId
await host.dispose()
```

## Understand the implementation

`switch` serializes concurrent calls through an `opening` promise. It clears `current`, disposes the previous harness, then awaits `create`. A failed create leaves no active harness, so callers must handle the rejection. `active` throws when nothing is open. The host never lists or resumes sessions itself; the host-specific factory decides how `sessionId` maps to storage.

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

## Known Limitations and Deferred Work

- **One active harness.** No concurrent sessions in memory.
- **Switch disposes.** In-flight work must be rejected by the caller first.
- **No session metadata.** Listing belongs to persistence/API.
- **No cache.** Reopening a session builds a fresh harness.
- **No failure recovery.** A failed create leaves the host empty.

## Dev Note

This package exists so multi-session behavior is not reimplemented inside the Web server. It is the smallest state machine that makes `POST /api/session` safe: dispose before open, one switch at a time.
