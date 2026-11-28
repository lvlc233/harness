---
description: "Small UI primitives for the Harness workspace client: Modal, ConfirmDialog, Logo, AddMcpModal and McpLogModal"
kind: "package-reference"
---

# @new-harness/client-ui-kit

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-kit` holds the dependency-light primitives every other UI package renders through: `Modal` (portal + Escape/overlay close, `hasOpenModal()`), `ConfirmDialog`, `Logo` (with `Menu` / `MenuItem`), `AddMcpModal` and `McpLogModal`.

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
import { Modal } from '@new-harness/client-ui-kit/Modal'
import { ConfirmDialog } from '@new-harness/client-ui-kit/ConfirmDialog'
import { Logo, Menu, MenuItem } from '@new-harness/client-ui-kit/Logo'
```

Subpaths: `./Modal`, `./ConfirmDialog`, `./Logo`, `./AddMcpModal`, `./McpLogModal`; `.` re-exports all of them.

## Understand the implementation

These are presentational pieces with no page-level state. `Modal` portals into `document.body`, keeps a module-level open count for `hasOpenModal()` (used by the host's Escape handling), and closes on overlay click / Escape. The rest build on it.

## Further Exploration

- [`apps/client` rows](../../../apps/client/src/ui/rows.ts) — how default rows are resolved and overridden.
- [`apps/client` App](../../../apps/client/src/app/App.tsx) — where the slots are rendered.
- [`@new-harness/client-ui-core`](../core/README.md) — shared state and types.

## Model Experience

### What the model sees

Nothing. This package renders browser UI only; no text reaches the model context.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- Styles live in `apps/client/src/styles`; changing the look happens there, not here.
- No headless API: callers get the rendered dialog and callbacks, not a render prop.
- `Logo`'s `Menu` is a lightweight dropdown, not a full menu with keyboard type-ahead.

## Dev Note

Moved verbatim from `apps/client/src/shared/ui`; only import paths changed.
