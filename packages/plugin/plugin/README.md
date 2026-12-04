---
description: "Load local plugins from <home>/plugins/*.mjs; each exports apply(ctx, { home }) and can register services or tools."
kind: "package-reference"
---

# @new-harness/plugin

English | [中文](README.zh.md)

## Summary

`@new-harness/plugin` loads local `.mjs`/`.js` files from `<home>/plugins/` and calls their `apply(ctx, { home })` export. A plugin gets the full Cordis context, so it can declare tools, register services, or attach effects. Load failures are recorded per plugin and never abort host startup. `PluginHost` adds lifecycle: `load()`, `reload(name)`, `disable(name)` and `enable(name)`. A plugin that returns a disposer from `apply` can be unloaded cleanly; one that returns void can only rely on context disposal.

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

Scoped tools: `apply(ctx, api)` can call `api.declareTool(agent, definition)`; `ctx.agents.each((agent) => ...)` covers existing and future agents. `PluginHost` tracks the declaration and removes it on reload/disable, even if the plugin returns nothing.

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
- **No manifest, permissions, or dependencies.** Version is read from an exported string.
- **Agent scopes are real.** `agent.ctx` is a scope; `scopeOf(agent.ctx)` and `ctx.agents.each` are available.
- **Each plugin has its own scope fiber.** `apply` receives a context that delegates service reads to the host context and binds `on`/`once`/`effect`/`provide`/`accessor`/`mixin`/`use`/`inject` to a child fiber. Registrations via those members are withdrawn when the plugin is disabled, reloaded or unloaded; services stay reachable exactly as before. Effects on the process outside the context (spawned processes, written files, timers created via `setInterval`) are not reverted.
- **Clean unload needs a returned disposer, unless you use `api.declareTool`.** Direct `ctx.tools.declare` is not tracked by the fiber; `api.declareTool` is.
- **Reload is explicit.** `reload(name)` re-imports the file; there is no filesystem watcher.
- **Errors are not fatal.** A broken plugin is reported, not fixed or retried.

## Dev Note

Plugins are the escape hatch for host-specific wiring without adding a package to the core. Keeping the contract to `apply(ctx)` means the loader has no API of its own to version.
