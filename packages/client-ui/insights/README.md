---
description: "Usage and insight view for the Harness workspace client"
kind: "package-reference"
---

# @new-harness/client-ui-insights

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-insights` holds `InsightsView`: the active session's real token usage and cost, split by model with an explicit total row. It exports a lazy `InsightsView` and the `insights` stage row. The header also shows the session's mode id; usage is never grouped by node or phase — a mode has no topology.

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
import { InsightsView, manifest } from '@new-harness/client-ui-insights'

// manifest = { id: 'insights', slot: 'stage', title: '用量', component: InsightsView }
```

## Understand the implementation

The view is a lazy row like the other stage views; it calls `readUsage()` (`GET /api/usage`) whenever the active session changes and on refresh, and shows a real loading state until the payload arrives, an inline error if the request fails, and an empty state when the session has no model calls with usage. When data exists it renders totals plus a per-model table with a 合计 row. No price table means no amount: the view shows tokens and an `unknownCalls` chip instead of guessing. Formatting comes from `@new-harness/client-ui-core/format`.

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

- Data comes from `GET /api/usage` for the active session only; there is no cross-session aggregate.
- Charts are HTML bars, not a chart library.

## Dev Note

Moved verbatim from `apps/client/src/features/insights`; import paths changed and the lazy entry lives in `src/index.ts` now.
