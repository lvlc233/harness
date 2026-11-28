---
description: "Right-hand activity panel of the Harness workspace client: activity, files, changes and context tabs"
kind: "package-reference"
---

# @new-harness/client-ui-inspector

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-inspector` holds `Inspector`, the right-hand panel with the activity, files, changes and context tabs. It exports the `activity` row in the `inspector` slot.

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
import { Inspector, manifest } from '@new-harness/client-ui-inspector'

// manifest = { id: 'inspector', slot: 'inspector', title: '活动面板', component: Inspector }
```

## Understand the implementation

The host still owns the open/closed condition (`inspectorOpen` and the workbench side setting); the row only says what to render when that condition holds. Tabs keep their own local state inside `Inspector`.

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

- One panel per `inspector` slot; multiple inspector rows would render stacked.
- Tab ids are fixed to the four existing views.

## Dev Note

Moved verbatim from `apps/client/src/features/inspector`; only import paths changed.
