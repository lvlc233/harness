---
description: "Capability profile rows at <home>/profiles/<name>/profile.json: pick bundles, patch their rows with compose, resolve capability rows into createHarness options, and dump the result."
kind: "package-reference"
---

# @new-harness/profile

English | [中文](README.zh.md)

## Summary

`@new-harness/profile` is the data layer between a profile file and `createHarness`, on two tracks. The capability track: `BASE_ROWS` restates the current `createHarness` defaults as one row per capability; a user profile at `<home>/profiles/<name>/profile.json` replaces rows by id, deletes them with `"disabled": true`, and gets a warning for unknown ids; `rowsToOptions()` maps the final rows to the capability subset of `HarnessOptions`. The mounting track: `bundles` picks which bundle packages to load (`loadBundles()`), and `compose` patches their rows with `disabled` / whole-`config` replacement / `insert` repositioning (`resolveComposeRows()`) before `applyRows()` mounts them. `dumpProfile()` prints stable JSON for both tracks behind `--dump-profile`.

The package does not compose a harness and does not import `@new-harness/base`; it only produces option objects and row lists. Bundle packages are loaded by name at run time, so this package has no static dependency on them. It also owns the row-mounting contract: `RowMount<T>` is one row whose `mount(ctx, input, config)` installs its capability, and `applyRows(ctx, rows, input)` runs a list in order, passes `row.config` as the third argument, registers each returned cleanup on `ctx.effect`, and lets a later row with the same id replace an earlier one.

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

```json
{
  "name": "coder",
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
npm run chat -- --profile coder --dump-profile
npm run chat -- --profile default --dump-profile
```

Web:

```sh
npm run web:serve -- --profile coder
npm run web:serve -- --profile coder --dump-profile
```

Programmatic:

```ts
import { applyRows, dumpProfile, loadBundles, loadProfile, resolveComposeRows, rowsToOptions } from '@new-harness/profile'

const profile = await loadProfile(home, 'coder')
const options = rowsToOptions(profile.rows) // spread into createHarness

// The mounting track: load the profile's bundles, patch their rows, then mount.
const bundles = await loadBundles(profile.bundles)
const composed = resolveComposeRows(bundles, profile.compose)
console.log(composed.warnings) // unknown row ids, missing insert anchors
await applyRows(ctx, composed.rows, input)

console.log(dumpProfile(profile))
```

`loadBundles()` takes an optional `importModule` so tests (and callers with a custom loader) can replace the dynamic `import(name)`; `loadProfile()` never imports anything.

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

`loadProfile(home, name)` reads `<home>/profiles/<name>/profile.json`. A missing file is only tolerated for `default`, where `BASE_ROWS` and the default bundle names are returned as-is; a missing named profile throws with the full file path. Invalid JSON, a non-object top level, unknown top-level keys, a malformed row, or a row config with a wrong type or unknown key throws, always naming the file and the row position (`rows[2]`, `(id "sandbox")`). `bundles` must be an array of non-empty strings; absent and `[]` both mean the default `['@new-harness/bundle-core', '@new-harness/bundle-tools', '@new-harness/bundle-host']`, and an explicit list keeps its order. `compose` entries are validated in the same way: a non-empty `id`, a boolean `disabled`, an object `config`, and an `insert` with exactly one of `before` / `after`.

`loadBundles(names, { importModule? })` imports each name in order and reads its `profileBundle` export, falling back to top-level `rows` / `sessionRows` for bundles that export the two lists directly. Every bundle is validated: rows must be objects with a non-empty string `id` and a function `mount`, and a missing export throws. All failures mention the bundle name (`cannot load bundle "@new-harness/bundle-x": ...`), because a typo in a package name is the most common way this breaks. The `importModule` seam exists for tests and custom loaders; production code passes nothing and gets `import(name)`.

`resolveComposeRows(bundles, overrides)` flattens `rows` and `sessionRows` in bundle order first. A row id repeated across bundles keeps the first position and the last declaration (the same rule `applyRows()` and `resolveRows()` use). Then each override is applied in order: `disabled` deletes the row, `config` replaces the row's config wholesale (no deep merge), and `insert.before` / `insert.after` moves an existing row next to the anchor by id — it never copies a row and never adds one. Warnings, not errors, cover an unknown row id and a missing insert anchor; a row whose insert is missing its anchor stays where it was. Overrides are applied to whichever batch holds the id, so one profile can patch both `rows` and `sessionRows`.

`resolveRows(base, user)` keeps base order, replaces a row wholesale when the id matches, deletes it on `"disabled": true`, and turns unknown ids into a warning instead of an error so a newer profile does not break an older host. Duplicate user ids warn and the last declaration wins. `rowsToOptions(rows)` skips disabled rows, ignores unknown ids, and maps each known row to the identically named option; a row config without its key contributes nothing, so a user can write `{ "id": "memory", "config": { "enabled": false } }` but also just `{ "id": "preset", "config": { "name": "coder" } }`.

`dumpProfile(profile)` emits `{ name, bundles, compose, rows, warnings }` with rows sorted by id, object keys sorted recursively, and warnings sorted; `bundles` and `compose` keep their declaration order because they are assembly input. The same content always yields the same string. Entrances print it behind `--dump-profile` and exit 0.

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
- **No new bundle resolution.** `loadBundles()` resolves names with plain dynamic `import`, so a bundle must be a resolvable package name (`@new-harness/bundle-*` in the workspace). There is no search path, no relative-path form, and no ordering weight — the array order is the mount order.
- **Preset beats route.** The profile `route` row is dropped when an explicit `--preset`/session preset is in play, and a default-valued `route` row is never passed through. The profile cannot express "both my route and the preset's tools".
- **Strict config.** Wrong types, unknown config keys, a bad `bundles` shape and a bad `compose` shape are errors; unknown ids inside `compose` are warnings. There is no schema version and no migration.
- **No locking.** Two processes writing the same profile can lose an update.
- **Load time is process start.** Editing a profile affects the next process (or the next `--dump-profile`), not already running sessions.
- **Entrances only.** CLI and Web read profiles; `@new-harness/sdk` and `@new-harness/headless` still call `createHarness` directly (though `headless` forwards a `profile` option if one is passed).

## Dev Note

The rows mirror `createHarness` defaults one for one; those defaults now live in the row files of `packages/bundle/{core,tools,host}/src/index.ts` (and the default system prompt in `bundle-host`), so when one of them changes, `BASE_ROWS` in this package has to be re-checked. The default system prompt is deliberately not copied — one owner is better than two texts that silently drift. Row configs are strict on purpose: a profile that quietly ignores a misspelled `enabled` would boot a host that looks configured but is not.

Bundle loading is a run-time dynamic `import`, so this package stays free of static dependencies on the bundles (a bundle imports this package for its types). Tests inject `importModule` instead of relying on the real failure path: a genuinely broken dynamic import inside `tsx` reports a module-resolution error whose text is not stable, while the injected loader can prove the order, the fallback export shape, and the error message that names the bundle.

`compose` runs after all bundles are flattened, so an override can reach across bundles — `insert` from the tools bundle can anchor on a core row. Repositioning is deliberately not dependency-checked; the one dependency the bundle itself enforces through `state` is `subagents` → `delegate`/`team`, because leaving those tools mounted without the runtime would only fail on the first call.
