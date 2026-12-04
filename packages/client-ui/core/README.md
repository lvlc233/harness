---
description: "Shared UI state, types, formatting, platform helpers, highlighting, workbench definitions and demo seeds for the Harness workspace client"
kind: "package-reference"
---

# @new-harness/client-ui-core

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-core` holds the plumbing every UI package shares: the zustand store (`useUIStore`), the wire types, formatting helpers, platform shortcut labels, highlight.js registration, workbench definitions, the session/run adapters, and the demo seeds. It renders nothing.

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
import { useUIStore } from '@new-harness/client-ui-core/store'
import { cn, relativeTime } from '@new-harness/client-ui-core/format'
import { modKey } from '@new-harness/client-ui-core/platform'

const view = useUIStore((state) => state.view)
```

Subpaths: `./store`, `./types`, `./format`, `./platform`, `./highlight`, `./workbench`, `./harness-session`, `./harness-runtime`, `./attachments`, `./seed`; `.` re-exports all of them.

## Understand the implementation

The files were moved verbatim from `apps/client/src/shared` and `apps/client/src/demo`; only import paths changed. The store owns all client state and talks to the host through `harness-runtime` / `harness-session`, which are pure adapters over `fetch` and SSE data. Types mirror the HTTP wire format, so a server payload change must be mirrored here first. `attachments` holds the pure composer-blocks/history-blocks helpers; `harness-runtime` uploads image files to `POST /api/attachments` and turns content-addressed refs into cached blob URLs for `<img>` tags (Bearer headers cannot ride on an image request).

The session-level model selection also goes through `harness-runtime`: `selectHarnessModel(sessionId, { provider, model, reasoningEffort? })` first makes sure the session is open, then calls `POST /api/session/model`; the `selection` in `/api/models` and the `provider`/`model`/`reasoningEffort` on each `/api/sessions` row are the same selection. The store's `setModel()` / `setEffort()` patch locally first so the menu reacts immediately, then send the request; a failure rolls back and shows a toast. With no session yet (the hero page) they only remember a draft, and the store writes that draft as the session selection once the first message creates the session.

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

- No React components: this package is state, types and pure helpers only.
- Types are hand-written to match the wire format; nothing generates them from the server.
- Only the selected workbench id is persisted (localStorage); the rest of the store is in-memory.
- `ModelInfo` carries presentation fields only, not a model's `reasoningEfforts` metadata; the effort options are the fixed three levels in `Composer`.

## Dev Note

Moved verbatim from `apps/client/src/shared` and `apps/client/src/demo/seed.ts`. Import rewrites were limited to module specifiers; component code is untouched on purpose because visual parity is the acceptance bar.
