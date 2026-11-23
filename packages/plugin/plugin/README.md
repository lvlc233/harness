---
description: "Load local plugins from <home>/plugins/*.mjs; each exports apply(ctx, { home }) and can register services or tools."
kind: "package-reference"
---

# @new-harness/plugin

English | [中文](README.zh.md)

## Summary

`@new-harness/plugin` loads local `.mjs`/`.js` files from `<home>/plugins/` and calls their `apply(ctx, { home })` export. A plugin gets the full Cordis context, so it can declare tools, register services, or attach effects. Load failures are recorded per plugin and never abort host startup.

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

`<home>/plugins/hello.mjs`:

```js
export function apply(ctx) {
  ctx.tools.declare({
    name: 'hello_plugin',
    description: 'Say hi',
    parameters: { type: 'object', properties: {} },
    execute: () => ({ content: 'hi from plugin' }),
  })
}
```

```text
import { loadPlugins } from '@new-harness/plugin'

const infos = await loadPlugins(ctx, { home })
```

## Understand the implementation

Files are sorted by name and imported from a file URL with a cache-busting query. The loader accepts a named `apply` or a default-exported function; anything else is an error. `apply` may return a promise and is awaited sequentially. Each result is `{ name, path, error? }`; the base composition still returns `plugins` so hosts can print warnings.

## Further Exploration

- [`@new-harness/base`](../../bundle/base/README.md) — the `plugins` option and result.
- [`@new-harness/sdk`](../../sdk/sdk/README.md) — programmatic embedding without plugins.

## Model Experience

### What the model sees

Only what the plugin registers — for example extra tools and their schemas. The loader itself is invisible.

### Token effect

Depends on the plugin; extra tools add their schemas to each request.

### KV Cache effect

Depends on what the plugin changes.

## Known Limitations and Deferred Work

- **Arbitrary code.** Plugins run in-process with full context; there is no sandbox.
- **No manifest or version.** No dependencies, permissions, or compatibility checks.
- **No unload.** Plugins rely on `ctx.effect` and context disposal.
- **No hot reload.** Files are imported once per load call.
- **Errors are not fatal.** A broken plugin is reported, not fixed or retried.

## Dev Note

Plugins are the escape hatch for host-specific wiring without adding a package to the core. Keeping the contract to `apply(ctx)` means the loader has no API of its own to version.
