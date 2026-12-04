---
description: "Plugin management view for the Harness workspace client (list, reload, disable, enable)"
kind: "package-reference"
---

# @new-harness/client-ui-extensions

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-extensions` holds `ExtensionsView`: the loaded plugins and their reload/disable/enable actions, backed by `GET /api/plugins` and the plugin action routes. It exports a lazy `ExtensionsView` and the `extensions` stage row.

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
import { ExtensionsView, manifest } from '@new-harness/client-ui-extensions'

// manifest = { id: 'extensions', slot: 'stage', title: '扩展', component: ExtensionsView }
```

## Understand the implementation

The view calls `listPlugins()` on mount and renders one card per plugin: name, version, status and error. Reload/disable/enable call the matching host action and then re-read the list; failures stay inline instead of a silent no-op. There is no demo data in this view.

## Further Exploration

- [`apps/client` rows](../../../apps/client/src/ui/rows.ts) — how default rows are resolved and overridden.
- [`apps/client` App](../../../apps/client/src/app/App.tsx) — where the slots are rendered.
- [`@new-harness/client-ui-core`](../core/README.md) — shared state and runtime calls.

## Model Experience

### What the model sees

Nothing. This package renders browser UI only; no text reaches the model context.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **No install UI.** Plugins are files under `<home>/plugins/` loaded at host start; this view only manages the already-loaded set.
- **Plugins are trusted local code.** There is no sandbox; disabling stops later reloads, it does not undo side effects already applied.

## Dev Note

Was a three-tab demo (MCP/skills/hooks); those demo tabs and their seed state were deleted. The remaining view is the real plugin surface.
