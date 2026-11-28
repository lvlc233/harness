---
description: "Capability profile rows at <home>/profiles/<name>/profile.json: resolve rows into createHarness options, let explicit entry flags win, and dump the result."
kind: "package-reference"
---

# @new-harness/profile

English | [中文](README.zh.md)

## Summary

`@new-harness/profile` is the data layer between a profile file and `createHarness`. `BASE_ROWS` restates the current `createHarness` defaults as one row per capability; a user profile at `<home>/profiles/<name>/profile.json` replaces rows by id, deletes them with `"disabled": true`, and gets a warning for unknown ids. `rowsToOptions()` maps the final rows to the capability subset of `HarnessOptions`, and `dumpProfile()` prints stable JSON for `--dump-profile`.

The package does not compose a harness and does not import `@new-harness/base`; it only produces option objects. `@new-harness/base` keeps its current `createHarness` behavior.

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
  "bundles": ["base"],
  "rows": [
    { "id": "compaction", "config": { "mode": "summary", "maxHistoryChars": 12000 } },
    { "id": "memory", "disabled": true },
    { "id": "sandbox", "config": { "enabled": true, "kind": "windows-low", "deny": ["rm -rf"] } },
    { "id": "preset", "config": { "name": "coder" } }
  ]
}
```

Row ids and their config fields (a config replaces the base row as a whole; it is never deep-merged):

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
import { dumpProfile, loadProfile, rowsToOptions } from '@new-harness/profile'

const profile = await loadProfile(home, 'coder')
const options = rowsToOptions(profile.rows) // spread into createHarness
console.log(dumpProfile(profile))
```

## Understand the implementation

`loadProfile(home, name)` reads `<home>/profiles/<name>/profile.json`. A missing file is only tolerated for `default`, where `BASE_ROWS` is returned as-is; a missing named profile throws with the full file path. Invalid JSON, a non-object top level, unknown top-level keys, a malformed row, or a row config with a wrong type or unknown key throws, always naming the file and the row position (`rows[2]`, `(id "sandbox")`). `bundles` accepts absent, `[]`, or `["base"]`; anything else produces a warning and is ignored, because this slice only knows the base bundle.

`resolveRows(base, user)` keeps base order, replaces a row wholesale when the id matches, deletes it on `"disabled": true`, and turns unknown ids into a warning instead of an error so a newer profile does not break an older host. Duplicate user ids warn and the last declaration wins. `rowsToOptions(rows)` skips disabled rows, ignores unknown ids, and maps each known row to the identically named option; a row config without its key contributes nothing, so a user can write `{ "id": "memory", "config": { "enabled": false } }` but also just `{ "id": "preset", "config": { "name": "coder" } }`.

`dumpProfile(profile)` emits `{ name, rows, warnings }` with rows sorted by id, object keys sorted recursively, and warnings sorted, so the same content always yields the same string. Entrances print it behind `--dump-profile` and exit 0.

Entry precedence (implemented in `apps/cli` and `apps/web`, not here): an explicit flag wins over `<home>/settings.json`, which wins over the profile, which wins over the `createHarness` default. The base `route` row is intentionally not passed through, because passing it would hide a preset's provider/model; an explicit `--preset` or a session preset therefore wins over a non-default profile `route` row. `ProfileService` (`ctx.profile`) exposes the resolved rows, the mapped options and `dump()`, but entrances may use the pure functions instead; it has no mount side effects.

## Further Exploration

- [`@new-harness/base`](../../bundle/base/README.md) — `createHarness` and the defaults `BASE_ROWS` mirrors.
- [`@new-harness/preset`](../../preset/preset/README.md) — modes a `preset` row can point at.
- [`@new-harness/settings`](../../settings/settings/README.md) — host defaults that sit above the profile.
- [`@new-harness/home-paths`](../../util/home-paths/README.md) — where the home (and therefore `profiles/`) lives.
- [`@new-harness/cli`](../../../apps/cli/README.md) and [`@new-harness/web`](../../../apps/web/README.md) — the two entrances that wire `--profile`.

## Model Experience

### What the model sees

Only the effect of the rows: disabled capability rows remove the corresponding tools and context sections, `system-prompt` replaces the first system section when set, and `route` selects the provider/model. The profile JSON itself never enters a request.

### Token effect

Disabling `memory`, `session-tools`, `subagents`, `team`, `goal`, `schedule`, `feedback` or `lsp` removes tool schemas (and some system sections) from every request, which shrinks the prompt; changing `system-prompt` changes its length directly.

### KV Cache effect

Changing the `system-prompt` row or the `preset` row changes the system prefix, so the cache is cold on the next turn.

## Known Limitations and Deferred Work

- **One bundle.** `bundles` only accepts absent, `[]` or `["base"]`; anything else warns and is ignored. Layered bundles and patch semantics are the next slice.
- **Whole-row replacement.** A user config replaces the base config; there is no deep merge, so a compaction row that only sets `mode` falls back to the `createHarness` default budget.
- **Preset beats route.** The profile `route` row is dropped when an explicit `--preset`/session preset is in play, and a default-valued `route` row is never passed through. The profile cannot express "both my route and the preset's tools".
- **Strict config.** Wrong types and unknown config keys are errors; unknown row ids are warnings. There is no schema version and no migration.
- **No locking.** Two processes writing the same profile can lose an update.
- **Load time is process start.** Editing a profile affects the next process (or the next `--dump-profile`), not already running sessions.
- **Entrances only.** CLI and Web read profiles; `@new-harness/sdk` and `@new-harness/headless` still call `createHarness` directly.

## Dev Note

The rows mirror `createHarness` defaults one for one; when a default in `packages/bundle/base/src/index.ts` changes, `BASE_ROWS` in this package has to be re-checked. The default system prompt is deliberately not copied — one owner is better than two texts that silently drift. Row configs are strict on purpose: a profile that quietly ignores a misspelled `enabled` would boot a host that looks configured but is not.
