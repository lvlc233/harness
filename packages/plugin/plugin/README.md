---
description: "Local plugin packages: <home>/plugins/<name>/plugin.json manifests, dependency topology, tool-permission checks, install/remove and enable/disable/reload; legacy bare .mjs files still load."
kind: "package-reference"
---

# @new-harness/plugin

English | [中文](README.zh.md)

## Summary

`@new-harness/plugin` turns `<home>/plugins/` into a directory of manifest-backed plugin packages: each `<name>/plugin.json` declares name, version, entry, dependencies and permissions.tools, and `PluginHost` parses manifests, sorts by dependency topology, validates version ranges and tool permissions, and exposes load/reload/disable/enable/install/remove. Missing dependencies, unsatisfied versions, cycles, broken manifests and declared-vs-registered tool mismatches all produce an explicit status and error at load time instead of being skipped. Legacy bare `<home>/plugins/*.mjs` files still load (no manifest, no dependency or permission checks) but cannot be managed with install/remove; that is a deliberate compatibility choice, not a migration.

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

### Layout

```text
<home>/
  plugins/
    alpha/
      plugin.json
      index.mjs
    beta/
      plugin.json
      index.mjs
    legacy-tool.mjs        # legacy bare file, still loaded
  plugins.json             # { "disabled": ["beta"] }
```

`plugin.json`:

```json
{
  "name": "beta",
  "version": "1.2.0",
  "entry": "index.mjs",
  "description": "optional one-liner",
  "dependencies": { "alpha": "^1.0.0" },
  "permissions": { "tools": ["beta_lookup", "beta_write"] }
}
```

- `name` must equal the directory name; `version` is `MAJOR.MINOR.PATCH` (a pre-release suffix is accepted but ignored when comparing);
- `entry` is a relative path inside the package, must end with `.mjs`/`.js`, and must not escape the package;
- `dependencies` may only name other **plugin packages** (not legacy files); supported ranges are `*`, an exact version, `^`, `~`, `>`/`>=`/`<`/`<=`, and space-separated AND; `||` and hyphen ranges are rejected;
- `permissions.tools` is required (an empty array is fine): after load it is compared **exactly** with the tools the plugin actually registered; one missing or one extra fails the plugin.
- Unknown fields fail the manifest: the top level only allows `name`, `version`, `entry`, `description`, `dependencies` and `permissions`, and `permissions` only allows `tools`; a typo such as `permisions` or `dependecies` fails load/enable/install instead of continuing with empty permissions or dependencies.

The entry module exports `apply(ctx, api)` (or a default function). `api.declareTool(agent, definition)` registers a scoped tool; calling `ctx.tools.declare()` directly also works — both are counted for permissions and removed on disable/reload.

### CLI

```text
new-harness plugins list [--json]
new-harness plugins install <local-dir>
new-harness plugins remove <name>
new-harness plugins enable <name>
new-harness plugins disable <name>
new-harness plugins reload <name>
```

`--home` / `--profile` behave like other commands. The command only mounts rows and never opens a session. `install` copies a local directory to `<home>/plugins/<manifest.name>` (it never overwrites an installed package); `remove` deletes the installed package directory; `enable`/`disable` update `plugins.json.disabled`; `reload` rebuilds every plugin in dependency order.

### API

`GET /api/plugins` returns `{ plugins }` rows with `name`, `version`, `status`, `error`, `kind` (package/legacy), `description`, `dependencies`; a status is one of `loaded`, `failed`, `disabled`, `blocked`. `POST /api/plugins/install { path }`, `POST /api/plugins/remove { name }`, plus the existing `/reload`, `/enable` and `/disable` (body `{ name }`). The Web plugin page keeps its list plus enable/disable/reload actions; install/remove are API-only for now.

## Understand the implementation

### Discovery, dependencies and order

The loader scans `plugins/`: a subdirectory with `plugin.json` is a package, a `.mjs`/`.js` file is a legacy plugin, and other entries are ignored. It first collects every valid manifest, then validates dependencies: missing targets, unsatisfied ranges, disabled targets and self-dependencies become errors; a DFS over the manifests detects cycles and marks every node in a cycle with `dependency cycle`; errors then propagate to dependents (`blocked by dependency ...`). Load order is the dependency topology (dependencies first, ties by name), with legacy files last, sorted by name. Every `load()` unloads the old instances and rebuilds the whole table, so repeated load/reload cannot leak scopes.

### Permissions

The `tools` service handed to a plugin is wrapped: every `ctx.tools.declare()` records the tool name and its disposer. After `apply()` returns, the loader compares `permissions.tools`, lists missing and extra names separately (for example `declared but not registered: x; registered but not declared: y`), and immediately unloads the plugin and removes the tools it declared. Tools registered asynchronously after `apply()` returns are not part of that check (see Limitations).

### Lifecycle and installation

- `load()`: discover + validate + load in topological order; returns unified statuses;
- `enable(name)`: idempotent when already loaded; otherwise re-checks that dependencies are installed, satisfy their ranges, are not disabled and are loaded, then writes the disabled list and applies;
- `disable(name)`: refuses when a loaded plugin package depends on it and lists the dependents; otherwise writes the disabled list and unloads;
- `install(sourceDir)`: reads the source manifest (the directory name may differ from manifest.name; the destination uses manifest.name), copies the directory, enables it by default, rebuilds;
- `remove(name)`: deletes only a plugin package directory; dependents become blocked on the rebuild; legacy files cannot be removed this way;
- `reload(name)`: v1 rebuilds all plugins in dependency order; there is no single-plugin hot swap.

The disabled list in `plugins.json` is a cross-process read-modify-write: it locks `<home>/plugins.json.lock`, reads the current list, mutates it and atomically replaces the file, so two host processes cannot overwrite each other from a stale list. See [`@new-harness/atomic-write`](../../util/atomic-write/README.md) for the primitives.

### Differences from DSH

DSH's plugin-manager manages pnpm bundles in a profile, registry installs, HMR and dependency build scripts. This package manages local plugin directories under `<home>`; `install` only copies a local directory, and there is no registry, lockfile, HMR or build-script approval. Dependency/version checks happen at load/enable time and nothing is downloaded.

## Further Exploration

- [`@new-harness/bundle-host`](../../bundle/host/README.md) — the `plugins` row creates `PluginHost` and calls `load()`.
- [`@new-harness/host-api`](../../host/api/README.md) — `/api/plugins*` routes.
- [`apps/cli`](../../../apps/cli/README.md) — the `plugins` subcommand.

## Model Experience

### What the model sees

Tools registered by plugins and their schemas enter requests; loader statuses and errors stay in the host (the harness `plugins` result, CLI/Web lists) and never enter the conversation. A broken plugin does not fail host startup, and the model cannot repair it automatically.

### Token effect

Depends on what the plugins register; extra tool schemas enter every request.

### KV Cache effect

Depends on what a plugin registers; enabling/disabling plugins can change later tool declarations.

## Known Limitations and Deferred Work

- **Arbitrary code, no sandbox.** Plugins run in the host process with a full context; the manifest is an installation/dependency contract, not a security sandbox.
- **Permissions cover tool names only.** Services, events, network and filesystem access are not checked; only tools registered through `ctx.tools.declare()` (including `api.declareTool`) during `apply()` are covered, and asynchronous registrations after `apply()` returns are not part of that check.
- **Dependencies point to plugin packages only.** Legacy files cannot be depended on; the graph knows only name/version and does not resolve peer or engine compatibility transitively.
- **Version ranges are a subset.** `||`, hyphen ranges and wildcards such as `1.x` are not supported; a pre-release suffix parses but is ignored in comparisons.
- **install only copies a local directory.** No registry, git, tarball, lockfile, integrity check or build scripts; whatever is in the source directory is copied. It never overwrites an installed package, so upgrading means remove then install.
- **remove does not cascade.** Dependents become blocked and must be handled manually; legacy files can only be deleted by hand.
- **reload rebuilds everything.** There is no single-plugin hot swap, file watching or HMR; a reload briefly unloads and re-runs every enabled plugin, and process/file side effects from plugins are not undone.
- **Status precedence.** A plugin that is both disabled and has a dependency error shows `blocked` (dependency cause before `disabled`) so it is clear why it cannot be enabled.
- **No signature or origin checks.** Anyone who can write `<home>/plugins` can change plugin code; a client allowed to call `/api/plugins/install|remove` has host-level power, and the API's auth/loopback guard is the only boundary.

## Dev Note

The manifest is an installation contract, not a security boundary. The implementation deliberately turns permission mismatches, dependency blocks and broken manifests into observable statuses instead of skipping them or failing host startup; legacy bare files are kept so this version does not force a migration. DSH's registry/HMR/build-approval surface is out of scope for v1, and the README states that tradeoff.
