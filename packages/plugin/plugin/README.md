---
description: "Local plugin platform: content-hashed artifacts, npm registry install via npm pack --ignore-scripts, transactional install/upgrade/remove with a reproducible lockfile, recursive plugin dependencies, and registration-point tool/service permission checks."
kind: "package-reference"
---

# @new-harness/plugin

English | [中文](README.zh.md)

## Summary

`@new-harness/plugin` is the local plugin platform behind `ctx.plugins`. A plugin package is a content-hashed artifact: `<home>/plugins/<name>/plugin.json` declares name, version, entry, dependencies and `permissions.tools` / `permissions.services`; the loader verifies the hash, sorts by dependency topology, validates versions and enforces both permission lists at registration time. Installation, upgrade, downgrade and removal run as recoverable transactions (`plan → stage → verify → activate → commit`, with a write-ahead journal), and committed state is recorded in `<home>/plugins/plugins.lock.json`. `installFromRegistry(spec)` fetches npm package tarballs through `npm pack --ignore-scripts`, recursively installs missing plugin dependencies, and feeds the same transaction. Missing dependencies, unsatisfied versions, cycles, broken manifests, modified live files and declared-vs-registered mismatches all fail explicitly instead of being skipped.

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

### Layout

```text
<home>/
  plugins/
    .staging/              # transaction staging (transient)
    .trash/                # replaced versions during commit (transient)
    .install-journal.json  # write-ahead journal for crash recovery (transient)
    alpha/
      plugin.json
      index.mjs
    beta/
      plugin.json
      index.mjs
  plugins.json             # { "disabled": ["beta"] }
  plugins/plugins.lock.json # committed artifacts + content hashes
```

`plugin.json`:

```json
{
  "name": "beta",
  "version": "1.2.0",
  "entry": "index.mjs",
  "description": "optional one-liner",
  "dependencies": { "alpha": "^1.0.0" },
  "permissions": {
    "tools": ["beta_lookup", "beta_write"],
    "services": ["beta_cache"]
  }
}
```

- `name` must equal the installed directory name; `version` is `MAJOR.MINOR.PATCH` (a pre-release suffix is accepted but ignored when comparing);
- `entry` is a relative path inside the package, must end with `.mjs`/`.js`, and must not escape the package;
- `dependencies` may only name other **installed plugin packages**; supported ranges are `*`, an exact version, `^`, `~`, `>`/`>=`/`<`/`<=`, and space-separated AND; `||` and hyphen ranges are rejected;
- `permissions.tools` and `permissions.services` are required (empty arrays are fine). Tool declarations are checked exactly at `ctx.tools.declare()`; service providers are checked at `ctx.provide`/`ctx.accessor`/`ctx.mixin`. A plugin cannot register outside its declaration.
- Unknown fields fail the manifest: the top level only allows `name`, `version`, `entry`, `description`, `dependencies` and `permissions`; `permissions` only allows `tools` and `services`. A typo fails load/enable/install instead of continuing with empty permissions.

The entry module exports `apply(ctx, api)` (or a default function). `api.declareTool(agent, definition)` declares the tool in that agent's domain (`agent.scope`) and returns its disposer; calling `ctx.tools.declare()` directly declares in the caller's own domain. Both are counted for permissions and removed on disable/reload.

### CLI

```text
new-harness plugins list [--json]
new-harness plugins install <local-dir>
new-harness plugins add <npm-spec>
new-harness plugins remove <name>
new-harness plugins enable <name>
new-harness plugins disable <name>
new-harness plugins reload <name>
```

`--home` / `--profile` behave like other commands. The command only mounts rows and never opens a session. `install` runs the install transaction against a local directory. `add` fetches an npm package spec through `npm pack <spec> --ignore-scripts`, extracts the tarball, installs missing plugin dependencies recursively, and then runs the same install transaction; npm resolves registry, tags, ranges, auth and proxy. `remove` runs the remove transaction; dependents become blocked on the rebuild. `enable`/`disable` update `plugins.json.disabled`; `reload` rebuilds every plugin in dependency order.

### API

`GET /api/plugins` returns `{ plugins }` rows with `name`, `version`, `status`, `error`, `description`, `dependencies`, `permissions`, `contentHash` and `source` (`installed`/`dev`); a status is one of `loaded`, `failed`, `disabled`, `blocked`. `POST /api/plugins/install` accepts exactly one of `{ path }` (local directory) or `{ spec }` (npm spec); `POST /api/plugins/remove { name }`, plus the existing `/reload`, `/enable` and `/disable` (body `{ name }`). The Web plugin page exposes the same actions and a source selector for local path vs npm spec.

## Understand the implementation

### Artifact, transaction and lockfile

`readArtifact(sourceDir)` reads the manifest, resolves the entry and computes a SHA-256 over every regular file in the package with sorted relative paths; symlinks are rejected. The lockfile `<home>/plugins/plugins.lock.json` records `{ version, contentHash, entry, dependencies }` per installed name with fixed key order and two-space JSON, so the same artifact set produces byte-identical lockfiles across homes.

Installation runs `planInstall()` first (read-only: install/upgrade/downgrade/replace/noop), then stages into `plugins/.staging/<uuid>`, re-verifies the hash, manifest, dependency ranges and forced version direction, moves the previous live directory to `plugins/.trash`, renames the staged directory into place, and writes the lockfile as the commit point. Any failure rolls back. A write-ahead `.install-journal.json` lets the next `load()` or transaction recover after a process kill: it either finishes the commit or restores the previous live artifact. The live directory is only ever the complete old artifact or the complete new one.

### Discovery, dependencies and order

The loader scans `plugins/`: only a subdirectory with `plugin.json` is a plugin; every other entry is ignored. For installed packages it re-computes the content hash and fails the row if the live files no longer match the lockfile. It collects every valid manifest, then validates dependencies: missing targets, unsatisfied ranges, disabled targets and self-dependencies become errors; a DFS detects cycles and marks every node in a cycle with `dependency cycle`; errors propagate to dependents (`blocked by dependency ...`). Load order is the dependency topology (dependencies first, ties by name). Every `load()` unloads the old instances and rebuilds the whole table.

### Permissions

The context handed to a plugin is scoped and permission-checked at registration points. `ctx.tools.declare()` (including `api.declareTool`) records the tool name and checks it against `permissions.tools` immediately; `ctx.provide`, `ctx.accessor` and `ctx.mixin` check against `permissions.services`. Registering an undeclared tool or service throws. After `apply()` returns, the loader compares the declared tool set exactly with what was registered and unloads the plugin on any missing or extra name. Closing the plugin scope rejects any asynchronous registration that arrives later (`scope is closed`). This is a registration contract, not an OS sandbox: code still runs in the host process and can do anything the host can.

### Lifecycle

- `load()`: recover interrupted transactions, discover, verify hashes, validate dependencies, load in topological order;
- `enable(name)`: idempotent when already loaded; otherwise checks that dependencies are installed, satisfy their ranges, are not disabled and are loaded, then writes the disabled list and applies;
- `disable(name)`: refuses when a loaded plugin package depends on it and lists the dependents; otherwise writes the disabled list and unloads;
- `install(sourceDir)`: read-only plan, then the transaction above; same-name upgrades/downgrades are allowed, no-op for an identical artifact;
- `installFromRegistry(spec)`: `npm pack spec --ignore-scripts` into a temp directory, extract and reject traversal/symlinks, recursively install missing plugin dependencies (cycle-detected), then run the same transaction; `installed` lists dependencies before the top-level plugin;
- `remove(name)`: transactional remove of an installed package; dependents are not cascaded;
- `reload(name)`: rebuilds all plugins in dependency order; there is no single-plugin hot swap.

The disabled list in `plugins.json` and the plugin lockfile are both cross-process read-modify-write files protected by [`@new-harness/atomic-write`](../../util/atomic-write/README.md) locks and atomic replacement.

### Differences from DSH

DSH's plugin-manager manages pnpm bundles in a profile, registry installs, dependency build scripts, signature/provenance and HMR. This package owns local artifacts under `<home>` and also fetches npm package specs through `npm pack --ignore-scripts`: content hashes, a reproducible lockfile, transactional install/upgrade/remove, recursive plugin dependencies and registration-point permission checks. It does not run package build scripts or verify signatures/provenance.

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

## Known Limitations

- **Arbitrary code, no OS sandbox.** Plugins run in the host process with a scoped context; they can still use dynamic import/eval and anything the host process can. Permissions constrain registration points, not filesystem/network/process access.
- **No build scripts, signature or provenance.** `npm pack --ignore-scripts` never executes lifecycle scripts; tarballs are not signature-verified, registry auth/proxy come from npm's own configuration, and plugin code remains host-process arbitrary code.
- **Permission checks cover registration points.** A service registered indirectly inside a component passed through `ctx.use` is not re-checked by this package; async registration after scope close is rejected rather than reconciled.
- **Dependencies point to plugin packages only.** The graph knows name/version and its documented range subset, not peer dependencies or engine compatibility.
- **Version ranges are a subset.** `||`, hyphen ranges and wildcards such as `1.x` are not supported; a pre-release suffix parses but is ignored in comparisons.
- **`reload` rebuilds every enabled plugin.** There is no single-plugin hot swap; file watching, hot replacement and undoing process/file side effects are not provided.
- **Status precedence.** A plugin that is both disabled and has a dependency error shows `blocked` (dependency cause before `disabled`).
- **Host-level trust for management.** Anyone who can write `<home>/plugins` or call `/api/plugins/install|remove` has host-level power; the API's auth/loopback guard is the only boundary.

## Dev Note

The manifest is an installation and registration contract, not a security boundary. The platform deliberately makes hashes, lockfile, transactions, dependency errors and permission mismatches observable facts instead of skipping them or failing host startup. Build scripts are never executed, tarballs are not signature-verified, and plugin code runs in the host process.
