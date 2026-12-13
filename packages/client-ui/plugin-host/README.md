---
description: "Browser-side UI plugin host: parses /ui-plugins/boot.json, applies each plugin module inside its own Cordis fiber, exposes lazily loaded rows, and hot-swaps by entry revision."
kind: "package-reference"
---

# @new-harness/client-ui-plugin-host

English | [中文](README.zh.md)

## Summary

The browser half of the UI plugin protocol. The host composes `<home>/ui-plugins/*` into a boot graph at `GET /ui-plugins/boot.json`; this package validates that graph, turns each declared row into a lazily imported React component, applies each plugin's `apply(api)` inside its own Cordis fiber, and hot-swaps plugins when the host pushes a new revision. It has no presentation of its own: hosts decide where the returned rows are mounted (a workbench slot, a summoned surface, a panel).

Valid slots are `stage` / `overlay` / `inspector` / `dock`. `dock` asks the host to render the row as a persistent entry chip on the session bar that summons the surface on click — it says how to present the row, not what it does; removing a plugin that declares a dock entry removes the chip with it.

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

```ts
import { createPluginRuntime, loadPluginBoot, watchPluginRevision } from '@new-harness/client-ui-plugin-host'

const boot = await loadPluginBoot()
const runtime = createPluginRuntime(boot)
runtime.subscribe(() => {
  for (const row of runtime.rows()) mount(row) // row = { id, slot, component, title?, order? }
})
watchPluginRevision(boot.revision, {
  onChange: async () => {
    const next = await loadPluginBoot()
    await runtime.sync(next)
  },
})
```

`loadPluginBoot()` returns an empty graph when the endpoint is missing or malformed; no plugins is a legal state. `createPluginRuntime()` registers lazy components only — plugin modules are imported on first render of a row, or preloaded with `runtime.load(entryId)`. `runtime.sync(next)` diffs by plugin id and `entry.rev`: changed products are disposed (`await fiber.dispose()`) and re-applied, removed plugins lose their rows, styles and services. A different host `release` calls the injected `reload()` (default: page reload) instead of hot-swapping.

`parsePluginBoot(value)` is the pure validator for tests and custom transports: unknown shapes drop entries/rows, duplicate plugin ids keep the first, warnings are preserved.

## Understand the implementation

The host owns the browser-side protocol, not the UI:

| Piece | Responsibility |
|---|---|
| `parsePluginBoot` | Validate `release` / `revision` / `entries` / `rows`; never throw, drop bad pieces |
| `loadPluginBoot` | `GET /ui-plugins/boot.json`; missing endpoint or bad JSON → empty graph |
| `createPluginRuntime` | Cordis root context, per-plugin fibers, lazy row components, rev-based hot replacement |
| `watchPluginRevision` | `GET /ui-plugins/events` SSE; call `onChange` when revision differs from the boot graph |
| `mergePluginRows` | Merge plugin rows into host defaults by id (plugin wins), append new ids |
| `renderPluginRow` | Render one row; missing instance or render function warns and returns `null` |

`api` passed to `apply()` is `{ React, h, Fragment, modules, ctx, provide, get, effect }`. `provide`/`get`/`effect` proxy to the plugin's Cordis context, so unloading the fiber cascades services away and runs effect cleanups. `modules` is the fixed table (`react`, `react-dom`, `react-dom/client`); a plugin that lists an unavailable module in `newHarness.client.external` is skipped. Styles declared in `newHarness.client.styles` are injected as `<link data-ui-plugin>` and removed by the same fiber effect.

## Further Exploration

- [`@new-harness/client-ui-core`](../core/README.md) — the shared store and API runtime the host's consumers use.
- `apps/studio/src/runtime/plugin-surfaces.ts` — mapping plugin rows to summoned surfaces.
- `apps/web/src/server.ts` — boot graph composition, revision push, and plugin file serving.

## Model Experience

Plugins never reach the model. A UI plugin contributes browser rows; host plugins (`<home>/plugins`) contribute tools and services. A mode contract does not name plugins; the two supply lines meet only at the presentation layer.

## Known Limitations

- Plugin code is trusted local code: loading a module executes it. The protocol has no sandbox.
- Rows are declared by the manifest; a plugin cannot add rows at runtime beyond what `/ui-plugins/boot.json` reports.
- `release` changes (host version/commit) force a full page reload instead of an in-place swap.
- The fixed module table exposes React only; plugins cannot bundle their own React copy.

## Dev Note

- `src/index.ts` — the whole runtime: boot validation, Cordis fibers, lazy rows, hot replacement, revision SSE.
- `tests/ui-plugins.spec.ts` — contract tests: graph validation, row merging, fiber service/effect cascade, rev replacement, release fallback.
