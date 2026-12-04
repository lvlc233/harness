---
description: "Settings overlay for the Harness workspace client"
kind: "package-reference"
---

# @new-harness/client-ui-settings

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-settings` holds `SettingsModal`: general, appearance, model catalog, composition modes, permissions, shortcuts and data tabs in a portal dialog. It exports a lazy `SettingsModal` and the `settings` overlay row.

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
import { SettingsModal, manifest } from '@new-harness/client-ui-settings'

// manifest = { id: 'settings', slot: 'overlay', title: '设置', component: SettingsModal }
```

## Understand the implementation

The host keeps the open condition (`settingsOpen`); the row only picks what renders when it is true. The modal portals into `document.body`, so its DOM position does not depend on where the row sits.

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

- Overlay only: rendering it without the host condition would open it permanently.
- Reads and writes settings through the store; no server-side settings route yet.

## Dev Note

Moved verbatim from `apps/client/src/shell/overlays/SettingsModal.tsx`; import paths changed and the lazy entry lives in `src/index.ts` now.
