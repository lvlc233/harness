---
description: "Command palette overlay for the Harness workspace client"
kind: "package-reference"
---

# @new-harness/client-ui-palette

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-palette` holds `CommandPalette`: the ⌘K dialog that jumps to views, sessions and commands. It exports a lazy `CommandPalette` and the `palette` overlay row.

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
import { CommandPalette, manifest } from '@new-harness/client-ui-palette'

// manifest = { id: 'palette', slot: 'overlay', title: '命令面板', component: CommandPalette }
```

## Understand the implementation

The host keeps the open flag (`paletteOpen`) and the ⌘K binding, which only fires in the default layout. The palette portals into `document.body` and filters entries from the store.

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

- ⌘K still opens the host state even if the row is disabled; the overlay then renders nothing, which looks like a dead shortcut.
- Entries are derived from the store, not configurable from the override file.

## Dev Note

Moved verbatim from `apps/client/src/shell/overlays/CommandPalette.tsx`; import paths changed and the lazy entry lives in `src/index.ts` now.
