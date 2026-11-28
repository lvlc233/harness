---
description: "Capability profile rows at <home>/profiles/<name>/profile.json: pick bundles, patch their rows with compose, resolve capability rows into createHarness options, pick an entrance via entry, dump the manifest / composed rows / JSON Schema, and watch the file for hot reload."
kind: "package-reference"
---

# @new-harness/profile

English | [中文](README.zh.md)

## Summary

`@new-harness/profile` is the data layer between a profile file and `createHarness`, on three tracks. The capability track: `BASE_ROWS` restates the current `createHarness` defaults as one row per capability; a user profile at `<home>/profiles/<name>/profile.json` replaces rows by id, deletes them with `"disabled": true`, and gets a warning for unknown ids; `rowsToOptions()` maps the final rows to the capability subset of `HarnessOptions`. The mounting track: `bundles` picks which bundle packages to load (`loadBundles()`), and `compose` patches their rows with `disabled` / whole-`config` replacement / `insert` repositioning (`resolveComposeRows()`) before `applyRows()` mounts them. The installation track: `installBundle()` / `removeBundle()` / `listProfileBundles()` run npm inside `<home>/profiles/<name>/`, check each package's `engines.newHarness` against the host version, roll an incompatible install back, and keep the name in the manifest's `bundles`. `dumpProfile()` prints stable JSON for both data tracks behind `--dump-profile`; `dumpConfig()` prints the rows that will actually mount (after `compose`, in mount order) behind `--dump-config`, and `dumpConfigSchema()` prints a draft 2020-12 JSON Schema for `profile.json` behind `--dump-config-schema`, whose `compose` vocabulary is the loaded bundles' row ids. `watchProfile()` reports edits to `profile.json` as content-sha1 revisions; the Web host uses it to hot-reload a running server.

The manifest's optional `entry` decides what `dsh <profile>` starts: `chat` (default, terminal REPL), `web` (HTTP host), `headless` (one prompt, one answer, exit), `sdk` (programmatic client REPL), or `acp` (a reserved value this build reports as unavailable). This package only stores and validates it (`profile.entry`, checked against `PROFILE_ENTRIES`); the CLI's launcher does the dispatch.

The package does not compose a harness and does not import `@new-harness/base`; it only produces option objects and row lists. Bundle packages are loaded by name at run time, so this package has no static dependency on them. It also owns the row-mounting contract: `RowMount<T>` is one row whose `mount(ctx, input, config)` installs its capability, and `applyRows(ctx, rows, input)` runs a list in order, passes `row.config` as the third argument, registers each returned cleanup on `ctx.effect`, and lets a later row with the same id replace an earlier one.

It also owns the base-home → data-root mapping: `profileDataHome(baseHome, name)` returns `baseHome` for `default` and `<baseHome>/profiles/<name>` for any other profile, so a named profile keeps its sessions, settings, presets and plugin data next to its `profile.json`.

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

A profile is a directory under the harness home. `default` is implicit: with no `profiles/default/profile.json`, the base rows apply unchanged. Every other name must have a file.

```text
<home>/profiles/<name>/profile.json
```

`profileDataHome(baseHome, name)` is the runtime data root of a profile. `default` returns `baseHome` itself, so `<home>/sessions`, `<home>/settings.json` and `<home>/presets/` keep their existing paths. Any other name returns `<baseHome>/profiles/<name>` — the profile directory is its own data root, so sessions, settings, presets and plugin data sit next to `profile.json`. The entrances (CLI/Web) use this mapping; `loadProfile()` itself only reads the manifest and reports that directory as `profile.dir` without creating it.

```json
{
  "name": "coder",
  "entry": "chat",
  "bundles": ["@new-harness/bundle-core", "@new-harness/bundle-tools", "@new-harness/bundle-host"],
  "compose": [
    { "id": "web", "disabled": true },
    { "id": "todo", "insert": { "before": "tool-fs" } }
  ],
  "rows": [
    { "id": "compaction", "config": { "mode": "summary", "maxHistoryChars": 12000 } },
    { "id": "memory", "disabled": true },
    { "id": "sandbox", "config": { "enabled": true, "kind": "windows-low", "deny": ["rm -rf"] } },
    { "id": "preset", "config": { "name": "coder" } }
  ]
}
```

`rows` (above) configure capabilities and map to `HarnessOptions`; `compose` (above) patches the rows a bundle actually mounts. Their ids come from different vocabularies: a `compose` entry uses the bundle row id (`fs-provider`, `tool-fs`, `web`, `subagents`, `delegate`, `session-title`, …), while a `rows` entry uses the capability id in the table below. Bundle row ids are listed in the README of each bundle ([core](../../bundle/core/README.md), [tools](../../bundle/tools/README.md), [host](../../bundle/host/README.md)).

`entry` (above) picks the entrance: `dsh coder` starts whatever `entry` says instead of always opening the chat REPL. `chat` (the default) opens the terminal REPL; `web` starts the HTTP host; `headless` runs one prompt from the remaining positional arguments and exits; `sdk` opens the programmatic client's REPL; `acp` is reserved for a future ACP entrance and this build fails with `profile entry "acp" is not available in this build`. An unknown value is a load error that lists all five legal ones. The entrance-specific options (`--port`, `--token`, `--yes`, `--model`, `--preset`, `--title` for `web`; `--yes` for `headless`) stay on the command line and are passed through by the launcher, not stored in the profile.

A capability row id and its config fields (a config replaces the base row as a whole; it is never deep-merged):

| Row id | Config | Maps to |
|---|---|---|
| `system-prompt` | `{ "text": string }` | `systemPrompt`; the base row has an empty config, so `createHarness` keeps its own default prompt |
| `route` | `{ "provider": string, "model": string }` | `route` |
| `compaction` | `{ "mode": "basic" \| "summary", "maxHistoryChars": integer }` | `compaction`, `maxHistoryChars` |
| `environment` | `{ "enabled": boolean }` | `environment` |
| `plugins` | `{ "enabled": boolean }` | `plugins` |
| `memory` | `{ "enabled": boolean }` | `memory` |
| `session-tools` | `{ "enabled": boolean }` | `sessionTools` |
| `sandbox` | `{ "enabled": boolean, "kind": "local" \| "windows-low", "deny": string[] }` | `sandbox`, `sandboxDeny` |
| `lsp` | `{ "enabled": boolean }` | `lsp` |
| `goal` | `{ "enabled": boolean }` | `goal` |
| `schedule` | `{ "enabled": boolean }` | `schedule` |
| `feedback` | `{ "enabled": boolean }` | `feedback` |
| `subagents` | `{ "enabled": boolean }` | `subagents` |
| `team` | `{ "enabled": boolean }` | `team` |
| `retries` | `{ "retries": integer }` | `retries` |
| `preset` | `{ "name": string }` | `preset`; there is no base row, add one to pin a mode |

CLI:

```sh
npm run chat -- --profile coder
npm run chat -- coder                 # same, but the entrance comes from the profile entry
npm run chat -- coder --resume
npm run chat -- --profile coder --dump-profile
npm run chat -- --profile coder --dump-config
npm run chat -- --profile coder --dump-config-schema
npm run chat -- --profile default --dump-profile
npm run chat -- sessions --profile coder
```

`new-harness <profile>` (in this repo `npm run chat -- <profile>`) reads the profile first and then starts its `entry`; known subcommands still win, so a profile named like `chat` or `run` is only usable with `--profile <name>`. `--dump-profile` works on the profile form too and inspects without launching anything.

`--dump-profile` reads only the manifest: `{ name, entry, dir, bundles, compose, rows, warnings }` with rows sorted by id. `--dump-config` loads the bundles too and prints `{ name, dir, bundles, rows, sessionRows, profileWarnings, composeWarnings }`, where `rows` are the post-`compose` rows in mount order (disabled rows already removed, `insert` already applied, each `{ id, config? }`) and `sessionRows` are ids only; this is the snapshot to check when a `compose` entry does not seem to do what you meant. `--dump-config-schema` prints the draft 2020-12 schema for `profile.json`: `entry` is enumerated from `PROFILE_ENTRIES`, capability row ids from `KNOWN_ROW_IDS`, and `compose` ids and its `insert` anchors from the rows the loaded bundles export before `compose` patches them (so a row you disable is still a legal target). Both of the latter exit 1 when a bundle cannot be loaded, and print warnings to stderr.

`--home` names the base home; with `--profile coder` the CLI reads and writes that profile's sessions, settings, presets, commands and plugin data under `<home>/profiles/coder`, while `default` keeps using `<home>`.

Installing bundle packages into a profile directory (npm is the default and the supported path; the package manager only runs when the flag selects it):

```sh
new-harness profile install ./bundle-hello --profile coder
new-harness profile install @scope/bundle-x@^1.2.0 --profile coder
new-harness profile list --profile coder
new-harness profile remove @scope/bundle-x --profile coder
```

`profile install` creates `<home>/profiles/<name>/package.json` when it is missing (`{ "name": "new-harness-profile-<name>", "private": true, "type": "module" }`; an existing file is left untouched), runs `<pm> install --no-audit --no-fund --ignore-scripts <spec>` in that directory, checks the installed package's `engines.newHarness`, appends the package name to `bundles` in `profile.json` (other fields are preserved and the file is written with sorted keys), and prints the name, version and declared range. `bundles` absent or `[]` means the default core → tools → host list, so an install appends to that list instead of replacing it. `profile remove` uninstalls the package and drops the name from `bundles`; a name that was not listed only gets uninstalled and the command still exits 0. `list` prints one bundle name per line.

A bundle declares host compatibility with the optional old-style range:

```json
{ "engines": { "newHarness": ">=0.1.0" } }
```

No `engines.newHarness` means compatible — the three workspace bundles (`bundle-core`, `bundle-tools`, `bundle-host`) have no such field. An invalid range, or a host version outside it, fails the install *and* rolls the dependency back (`npm uninstall`, plus a reinstall of the previous spec when the package was already a dependency), so a rejected bundle leaves neither a dependency nor a `bundles` entry behind.

Web:

```sh
npm run web:serve -- --profile coder
npm run web:serve -- --profile coder --dump-profile
```

Programmatic:

```ts
import { applyRows, dumpConfig, dumpConfigSchema, dumpProfile, installBundle, listProfileBundles, loadBundles, loadProfile, profileDataHome, removeBundle, resolveComposeRows, rowsToOptions, watchProfile } from '@new-harness/profile'

const profile = await loadProfile(home, 'coder')
const options = rowsToOptions(profile.rows) // spread into createHarness

// The runtime data root: base home for `default`, the profile directory otherwise.
// Pass it as createHarness's `home` so sessions/settings/plugins stay per profile.
const dataHome = profileDataHome(home, 'coder') // <home>/profiles/coder
console.assert(dataHome === profile.dir)

// The mounting track: load the profile's bundles, patch their rows, then mount.
// baseDir makes names resolve from the profile directory, which is where
// `profile install` put them (<home>/profiles/coder/node_modules).
const bundles = await loadBundles(profile.bundles, { baseDir: profile.dir ?? join(home, 'profiles', 'coder') })
const composed = resolveComposeRows(bundles, profile.compose)
console.log(composed.warnings) // unknown row ids, missing insert anchors
await applyRows(ctx, composed.rows, input)

console.log(dumpProfile(profile))

// What will actually mount, in mount order, and the schema a profile editor needs.
console.log(dumpConfig(profile, composed))
console.log(dumpConfigSchema(composed.rows.map((row) => row.id)))

// Watch <home>/profiles/coder/profile.json; the callback fires only when the
// content sha1 changes (same content saved again is ignored).
const stop = watchProfile(profile.dir ?? join(home, 'profiles', 'coder'), (event) => {
  console.log(event.revision) // 40 hex chars; changes on edit, not on every save
})
stop() // idempotent

// The installation track.
const installed = await installBundle({ home, profile: 'coder', spec: './bundle-hello' }) // { name, version?, engines? }
const names = await listProfileBundles(home, 'coder')
const removed = await removeBundle({ home, profile: 'coder', name: installed.name })
```

`loadBundles()` takes an optional `importModule` so tests (and callers with a custom loader) can replace the dynamic `import(name)`; `loadProfile()` never imports anything. `installBundle()` / `removeBundle()` default to `packageManager: 'npm'` and accept `hostVersion` so a caller (or a test) can pin the host version instead of reading it from the repository.

Row mounting (the three composition bundles in `packages/bundle/{core,tools,host}` use this):

```ts
import { applyRows } from '@new-harness/profile'
import type { RowMount } from '@new-harness/profile'

const rows: readonly RowMount<{ cwd: string }>[] = [
  { id: 'fs', mount: (ctx, input) => mountFsProvider(ctx, input.cwd) },
  { id: 'tools', mount: (ctx, input) => mountFileTools(ctx, { cwd: input.cwd }) },
  { id: 'tuned', config: { limit: 10 }, mount: (ctx, input, config) => mountTunedTools(ctx, config) },
]
await applyRows(ctx, rows, { cwd: process.cwd() })
// ctx.fiber.dispose() runs every cleanup in reverse order
```

## Understand the implementation

`loadProfile(home, name)` reads `<home>/profiles/<name>/profile.json`. A missing file is only tolerated for `default`, where `BASE_ROWS` and the default bundle names are returned as-is; a missing named profile throws with the full file path. Invalid JSON, a non-object top level, unknown top-level keys, a malformed row, or a row config with a wrong type or unknown key throws, always naming the file and the row position (`rows[2]`, `(id "sandbox")`). `entry` is optional and defaults to `chat`; anything outside `PROFILE_ENTRIES` (`chat`, `web`, `headless`, `sdk`, `acp`) throws with the full list, because a misspelled entrance would otherwise silently boot chat. `bundles` must be an array of non-empty strings; absent and `[]` both mean the default `['@new-harness/bundle-core', '@new-harness/bundle-tools', '@new-harness/bundle-host']`, and an explicit list keeps its order. `compose` entries are validated in the same way: a non-empty `id`, a boolean `disabled`, an object `config`, and an `insert` with exactly one of `before` / `after`. The result always carries `entry` (resolved, never undefined), `dir` (`<home>/profiles/<name>`, whether or not the directory exists) and the resolved bundles/rows; a manifest `name` override changes `name` but not `dir`, because `dir` is what the filesystem actually uses.

`loadBundles(names, { importModule?, baseDir?, hostVersion? })` imports each name in order and reads its `profileBundle` export, falling back to top-level `rows` / `sessionRows` for bundles that export the two lists directly. With `baseDir` it first resolves the name from `<baseDir>/package.json` with `createRequire` — that is how a bundle installed into `<home>/profiles/<name>/node_modules` is found — and falls back to a plain `import(name)`. `@new-harness/base`'s `composeHarness()` passes `profile.dir` as that `baseDir`, so a non-default profile still finds its installed bundles when `home` is already the profile's own data root. Every bundle is validated: rows must be objects with a non-empty string `id` and a function `mount`, and a missing export throws. After a real import it locates the package's own `package.json` and checks `engines.newHarness`; an incompatible bundle throws with name, version and range (`cannot load bundle "@scope/x"@1.0.0: requires engines.newHarness ">=9.0.0" but the host is 0.1.0`). When the manifest cannot be located the check is skipped — "not found" is not the same as "incompatible". All failures mention the bundle name (`cannot load bundle "@new-harness/bundle-x": ...`), because a typo in a package name is the most common way this breaks. The `importModule` seam exists for tests and custom loaders; injected modules skip both resolution and the engines check.

`installBundle({ home, profile, spec, packageManager?, hostVersion? })` runs the whole directory flow: `ensureProfilePackage()` writes the minimal `package.json` (or leaves an existing one alone, whatever it contains), the spec's package name is resolved first (a local path is read from its `package.json`, so a broken spec fails before anything is installed), `<pm> install --no-audit --no-fund --ignore-scripts <spec>` runs with `cwd` set to the profile directory, the new/changed keys of `dependencies` give the installed names, each package's `package.json` is read and checked with `checkBundleEngines(pkgJson, hostVersion)`, and only then is `bundles` updated. An incompatible package triggers `uninstall` of every name this call added or changed (and a reinstall of the old spec for changed ones) before the error is thrown. `checkBundleEngines()` treats a missing `engines` field, a missing `engines.newHarness` key and a non-object `engines` as compatible, requires a valid semver range otherwise, and reports a `reason` instead of throwing.

The package manager is chosen at call time: `'npm'` is the default and is spawned as `node <npm-cli.js> …` (spawning `npm.cmd` directly fails with `EINVAL` on Windows, and going through a shell would splice a user spec into a command line). `'pnpm'` is passed through by command name with a shell; on machines where pnpm is a corepack shim that downloads itself, that path may fail or write `packageManager` into the profile's `package.json`, which is why it is never the default and never exercised by the tests. `resolveHostVersion()` walks up from this package to the `new-harness` root `package.json` and falls back to `NEW_HARNESS_VERSION` / `0.0.0` when the package is used outside the repository.

`resolveComposeRows(bundles, overrides)` flattens `rows` and `sessionRows` in bundle order first. A row id repeated across bundles keeps the first position and the last declaration (the same rule `applyRows()` and `resolveRows()` use). Then each override is applied in order: `disabled` deletes the row, `config` replaces the row's config wholesale (no deep merge), and `insert.before` / `insert.after` moves an existing row next to the anchor by id — it never copies a row and never adds one. Warnings, not errors, cover an unknown row id and a missing insert anchor; a row whose insert is missing its anchor stays where it was. Overrides are applied to whichever batch holds the id, so one profile can patch both `rows` and `sessionRows`.

`resolveRows(base, user)` keeps base order, replaces a row wholesale when the id matches, deletes it on `"disabled": true`, and turns unknown ids into a warning instead of an error so a newer profile does not break an older host. Duplicate user ids warn and the last declaration wins. `rowsToOptions(rows)` skips disabled rows, ignores unknown ids, and maps each known row to the identically named option; a row config without its key contributes nothing, so a user can write `{ "id": "memory", "config": { "enabled": false } }` but also just `{ "id": "preset", "config": { "name": "coder" } }`.

`dumpProfile(profile)` emits `{ name, entry, bundles, compose, rows, warnings }` with rows sorted by id, object keys sorted recursively, and warnings sorted; `bundles` and `compose` keep their declaration order because they are assembly input. `entry` is always present, including the default `chat`. The same content always yields the same string. Entrances print it behind `--dump-profile` and exit 0.

`dumpConfig(profile, composed)` emits `{ name, dir, bundles, rows, sessionRows, profileWarnings, composeWarnings }`. The difference from `dumpProfile()` is that it snapshots the assembly result rather than the manifest: `rows` is `resolveComposeRows().rows` projected to `{ id, config? }` in mount order — disabled rows are gone, `insert` has already moved them — so rows are deliberately *not* sorted, because the order is the meaning. `sessionRows` is ids only (those rows mount after the session opens). Object keys are sorted recursively and both warning lists are sorted, so the same profile-plus-bundles always yields the same text. `config` is the whole row config as the bundles/mount code sees it, which makes `--dump-config` the way to check what a `compose` patch actually produced.

`dumpConfigSchema(rowIds)` emits a JSON Schema (draft 2020-12) for `profile.json`: top-level `name` / `entry` / `bundles` / `rows` / `compose`, `additionalProperties: false` everywhere, `entry` enumerated from `PROFILE_ENTRIES`, `rows[].id` enumerated from `KNOWN_ROW_IDS`, and `compose[].id` plus `compose[].insert.before|after` enumerated from the passed `rowIds` — the ids the loaded bundles export across both batches (mount-time and session rows), taken *before* `compose` patches them. That "before" matters: enumerating the post-compose rows would drop any row the manifest just disabled and make a valid manifest invalid against its own schema. The caller supplies the ids because this package does not load bundles itself. `insert` carries `oneOf: [{ required: ["before"] }, { required: ["after"] }]`, matching the loader's exactly-one-anchor rule. Row configs stay `type: "object"` with no field-level schema because they vary per row id.

`watchProfile(profileDir, onChange, { debounceMs?, pollMs? })` watches `<profileDir>/profile.json` and calls `onChange({ revision })` when the content changes. It covers three states: the file exists, the file does not exist yet (it waits for creation), and the directory itself does not exist yet (polling catches the eventual create). It holds a `fs.watch(directory)` for instant events and an `fs.watchFile(file)` poller as the fallback — Windows editors that replace the file (rename over it) and network drives can miss the former, and polling is the only thing that survives a deleted-and-recreated handle. Events are merged by `debounceMs` (default 200 ms) and `revision` is the sha1 of the file bytes, so saving without changing content does not call back. The baseline is read synchronously before the function returns, so anything written after the caller holds `stop` is a change; the initial read cannot race a write into silence. A read failure (file deleted, temporarily locked) still calls back with a revision derived from the error code and mtime — the caller decides what that means. `stop()` tears down the watcher, the poller and the pending timer, and is idempotent; both the `fs.watch` handle and the poll timer are unref'd so they never keep a process alive on their own.

Entry precedence (implemented in `apps/cli` and `apps/web`, not here): an explicit flag wins over `<home>/settings.json`, which wins over the profile, which wins over the `createHarness` default. The base `route` row is intentionally not passed through, because passing it would hide a preset's provider/model; an explicit `--preset` or a session preset therefore wins over a non-default profile `route` row. `ProfileService` (`ctx.profile`) exposes the resolved rows, the mapped options and `dump()`, but entrances may use the pure functions instead; it has no mount side effects.

`applyRows(ctx, rows, input)` is the mount side of the same row vocabulary. It deduplicates by id first, keeping the last declaration at its first position (the same "replace in place" rule `resolveRows()` applies to data), then awaits each `mount()` in order, passing `row.config` as the third argument (a row without `config` receives `undefined`). A mount may return a cleanup function; `applyRows` registers it as a `ctx.effect` labelled `row:<id>`, so `ctx.fiber.dispose()` tears rows down in reverse order and no row has to remember to unmount. A mount that throws propagates the error; rows already mounted stay mounted and are cleaned up with the context.

## Further Exploration

- [`@new-harness/base`](../../bundle/base/README.md) — `createHarness` and the defaults `BASE_ROWS` mirrors.
- [`@new-harness/preset`](../../preset/preset/README.md) — modes a `preset` row can point at.
- [`@new-harness/settings`](../../settings/settings/README.md) — host defaults that sit above the profile.
- [`@new-harness/home-paths`](../../util/home-paths/README.md) — where the home (and therefore `profiles/`) lives.
- [`@new-harness/cli`](../../../apps/cli/README.md) and [`@new-harness/web`](../../../apps/web/README.md) — the two entrances that wire `--profile`.

## Model Experience

### What the model sees

Only the effect of the rows: disabled capability rows and disabled bundle rows remove the corresponding tools and context sections, `system-prompt` replaces the first system section when set, and `route` selects the provider/model. The profile JSON itself never enters a request.

### Token effect

Disabling `memory`, `session-tools`, `subagents`, `team`, `goal`, `schedule`, `feedback` or `lsp` removes tool schemas (and some system sections) from every request, which shrinks the prompt; so does a `compose` entry that disables a bundle row such as `web`, `skills` or `tool-git`. Changing `system-prompt` changes its length directly.

### KV Cache effect

Changing the `system-prompt` row or the `preset` row changes the system prefix, so the cache is cold on the next turn.

## Known Limitations and Deferred Work

- **Compose cannot add rows.** `compose` can delete, re-configure and reposition existing bundle rows, but it cannot introduce a row a bundle did not export; new rows need a bundle (or a plugin) that exports them.
- **Row `config` is plumbed, not yet read.** `applyRows()` passes `row.config` to `mount()` as its third argument and `compose` can replace it wholesale, but none of the three bundles reads a row config today — capability settings still go through the `rows` track. The seam is there for bundle rows to adopt.
- **Repositioning can break dependencies.** Rows are ordered by dependency (`fs-provider` before `tool-fs`, `subagents` before `delegate`). `insert` is not dependency-aware: an override that moves a provider after its consumer fails at mount time. `disabled` is the one case with a documented cascade — `delegate` and `team` check the `subagents` row's state, so deleting `subagents` also removes those tools.
- **Whole-row replacement.** A `config` (on a capability row or on a `compose` entry) replaces the row's config as a whole; there is no deep merge, so a compaction row that only sets `mode` falls back to the `createHarness` default budget.
- **No search path in the default load.** `loadBundles()` without `baseDir` resolves names with plain dynamic `import`, so a bundle must be a resolvable package name (`@new-harness/bundle-*` in the workspace). Installed bundles resolve from the profile directory because `composeHarness()` passes `profile.dir` as `baseDir`. There is no ordering weight — the array order is the mount order.
- **Installation is npm-shaped.** `profile install` runs one `npm install` in the profile directory; it does not build a dependency graph, deduplicate against the workspace, or verify the bundle's exports (that happens on the next `loadBundles()`). `--pm pnpm` is passed through untested and a corepack shim may try to download pnpm.
- **engines is a warning, not a contract.** A missing `engines.newHarness` is compatible by design (the default workspace bundles do not declare it), so the check catches declared-unsupported bundles only; it does not pin a bundle to a host API version.
- **Preset beats route.** The profile `route` row is dropped when an explicit `--preset`/session preset is in play, and a default-valued `route` row is never passed through. The profile cannot express "both my route and the preset's tools".
- **Strict config.** Wrong types, unknown config keys, a bad `bundles` shape and a bad `compose` shape are errors; unknown ids inside `compose` are warnings. There is no schema version and no migration.
- **No locking.** Two processes writing the same profile can lose an update.
- **Load time is process start, except on Web.** CLI and a fresh process read the profile once; the Web host watches `<baseHome>/profiles/<name>/profile.json` with `watchProfile()` and, on change, reloads the profile and rebuilds the active harness under the same session id (it keeps the old harness when the reload or rebuild fails, logs to stderr, and reports the failure in `/api/profile`'s `warnings`). Already-running CLI sessions and the SDK do not reload.
- **Hot reload rebuilds, it does not patch.** A profile change tears down the active harness and builds a new one, so in-memory session state that only lived in the old context — the `todo_write` list, mounted MCP/LSP clients, plugin runtime state — starts over; the JSONL session record is reopened, so conversation history survives. Other already-open sessions in the Web `SessionHost` are disposed too and are recreated from disk on the next switch.
- **`watchProfile()` reports content, not intent.** It compares content sha1, so it cannot say which field changed, and a write that fails halfway through may produce an intermediate revision before the final one. `debounceMs` reduces but cannot eliminate that; read the returned revision's content (`loadProfile()`) rather than assuming one callback per logical edit.
- **`entry` selects the entrance, not the options.** The profile can say `web` but `--port`, `--token`, `--yes` and the model flags stay on the command line; a profile cannot pin them. A profile named like a subcommand (`chat`, `run`, …) must be selected with `--profile <name>` because known subcommands win.
- **`acp` is declared but not implemented.** The value is accepted by the schema so profiles can be written for a future ACP entrance; this build's launcher fails with `profile entry "acp" is not available in this build` instead of falling back to chat.
- **Entrances only.** CLI and Web read profiles; `@new-harness/sdk` and `@new-harness/headless` still call `createHarness` directly (though `headless` forwards a `profile` option if one is passed).

## Dev Note

The rows mirror `createHarness` defaults one for one; those defaults now live in the row files of `packages/bundle/{core,tools,host}/src/index.ts` (and the default system prompt in `bundle-host`), so when one of them changes, `BASE_ROWS` in this package has to be re-checked. The default system prompt is deliberately not copied — one owner is better than two texts that silently drift. Row configs are strict on purpose: a profile that quietly ignores a misspelled `enabled` would boot a host that looks configured but is not.

Bundle loading is a run-time dynamic `import`, so this package stays free of static dependencies on the bundles (a bundle imports this package for its types). Tests inject `importModule` instead of relying on the real failure path: a genuinely broken dynamic import inside `tsx` reports a module-resolution error whose text is not stable, while the injected loader can prove the order, the fallback export shape, and the error message that names the bundle.

`compose` runs after all bundles are flattened, so an override can reach across bundles — `insert` from the tools bundle can anchor on a core row. Repositioning is deliberately not dependency-checked; the one dependency the bundle itself enforces through `state` is `subagents` → `delegate`/`team`, because leaving those tools mounted without the runtime would only fail on the first call.

The installation track is fed by tests that create a temporary home and a temporary local fixture bundle, then really run npm against the absolute fixture path (`--no-audit --no-fund --ignore-scripts`, offline, about 1.5 s per install). The tests inject a fixed `hostVersion` so they do not depend on the repository version; the alternative — mocking the package manager — would not prove that `dependencies` and `node_modules` end up where `loadBundles({ baseDir })` looks. `removeBundle()` reports whether the manifest listed the name, not whether npm found anything to uninstall, because `npm uninstall` of an absent package succeeds; without that distinction `profile remove` could not report a typo.
