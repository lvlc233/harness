---
description: "Structural chrome of the Harness workspace client: Rail, TopBar, StatusBar, ToastStack and NotificationsPopover"
kind: "package-reference"
---

# @new-harness/client-ui-shell

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-shell` holds the page skeleton: the left `Rail`, `TopBar` (including the workbench switcher slot), `StatusBar`, `ToastStack` and `NotificationsPopover`. These are statically imported by the host and are not row-assembly targets — disabling one would break the layout skeleton.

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
import { Rail, StatusBar, ToastStack, TopBar } from '@new-harness/client-ui-shell'
```

## Understand the implementation

The components read the zustand store directly (`useUIStore`) and receive only a few flags from the host (`showDefaultViews`, `sidePanel`, `showTerminal`). They render the fixed grid columns the CSS expects, so they stay outside the row layer.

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

- Not overridable: the row layer covers the content area only; the shell is the skeleton.
- `TopBar` takes the workbench controls as children; moving that UI is a host change, not a package option.

## Dev Note

Moved verbatim from `apps/client/src/shell`; only import paths changed, and no manifest was added because these components are never assembler rows.
