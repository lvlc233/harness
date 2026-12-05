---
description: "Plugin management view for the Harness workspace client: real plugin rows, local install, remove, reload, enable/disable, and permission declarations shown as declarations only"
kind: "package-reference"
---

# @new-harness/client-ui-extensions

English | [中文](README.zh.md)

## Summary

`@new-harness/client-ui-extensions` holds `ExtensionsView`: the host's real plugin rows (name, version, kind, status, error, description, dependencies and optional declared tool permissions), plus install from a local directory, remove, reload and enable/disable. Data comes from `GET /api/plugins` through the `client-ui-core` runtime; install/remove call `/api/plugins/install|remove`. Failures are rendered inline and never turned into a success toast. It exports a lazy `ExtensionsView` and the `extensions` stage row.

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

The page's install field takes an absolute local directory. The host copies it to `<home>/plugins/<manifest.name>` and enables it; a manifest, dependency or permission error is returned as a non-2xx response and shown verbatim.

## Understand the implementation

The package splits presentation from data: `ExtensionsPanel` takes rows, loading/error state and callbacks as props and owns only the install input and the two-step remove confirmation; `ExtensionsView` calls the `client-ui-core` runtime (`listPlugins`, `installPlugin`, `removePlugin`, `reloadPlugin`, `setPluginEnabled`) and maps each row to `plugin-view.ts`'s `PluginViewRow`. No component speaks HTTP directly, and the package has no demo data.

The list keeps the previous real rows when a refresh fails and shows the read error above them. A row shows its status (`loaded` / `failed` / `disabled` / `blocked`) with the host's error text, its kind (`package` / `legacy`), its dependency ranges and, when the host reports them, the manifest's declared tool names. Legacy bare files have no manifest; the view says so instead of rendering an empty permission list. Only `package` rows get a remove action, because removing a legacy file is not a host operation.

`permissions.tools` is an installation-time contract — after `apply()` the host compares the declaration with the tools the plugin actually registered — not a sandbox. The UI labels it “声明（安装契约，不是安全边界）” and never claims the plugin is limited to those tools. When the host does not report permissions, the row says so explicitly rather than guessing.

## Further Exploration

- [`apps/client` rows](../../../apps/client/src/ui/rows.ts) — how default rows are resolved and overridden.
- [`apps/client` App](../../../apps/client/src/app/App.tsx) — where the slots are rendered.
- [`@new-harness/client-ui-core`](../core/README.md) — shared state and runtime calls.
- [`@new-harness/plugin`](../../plugin/plugin/README.md) — manifest, dependency and permission-check semantics.

## Model Experience

### What the model sees

Nothing. This package renders browser UI only; no text reaches the model context.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Install copies a local directory only.** No registry, tarball or version selection, and it never overwrites an installed package; upgrading means remove then install.
- **Permissions are declarations, not a boundary.** Plugins run in the host process with a full context; the manifest is an installation/dependency contract.
- **Reload rebuilds every plugin.** There is no single-plugin hot swap or file watching.
- **Remove does not cascade.** Dependents become blocked and must be handled manually; legacy bare files can only be deleted by hand.
- **Disabling does not undo side effects.** It stops later reloads, not effects already applied.

## Dev Note

Was a three-tab demo (MCP/skills/hooks); those demo tabs and their seed state were deleted. The remaining view is the real plugin surface. F3 split it into a props-driven panel plus a core-backed container so the component contract can be tested without a network, and added local install/remove to match the host routes that previously had no UI.
