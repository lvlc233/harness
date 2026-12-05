---
description: "Agent-mode presets: <home>/presets/<name>.md with optional front matter for prompt, model, tool allow/deny, read-only, max steps, and mode-level capability row overrides."
kind: "package-reference"
---

# @new-harness/preset

English | [中文](README.zh.md)

## Summary

`@new-harness/preset` defines an **agent mode**: a composition skeleton plus a system prompt and optional model route, tool allow/deny, read-only policy, max steps and mode-level capability row overrides. Files live in `<home>/presets/<name>.md`; front matter is optional, so older prompt-only presets still work. The base composition applies the mode when it creates the harness.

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

`<home>/presets/locked.md`:

```md
---
description: Read-only reviewer
model: deepseek-chat
readOnlyTools: true
maxSteps: 4
sandboxDeny: [" rm ]
tools:
  allow: [read_file, list_dir, find_files, search_text]
---
You review code. Never modify files.
```

A mode with a gate that routes after one decision:

```md
---
description: Gate, then act
skeleton:
  - id: gate
    gate:
      prompt: Decide whether tools are needed.
      routes:
        act: work
        answer: done
  - id: work
    react: {}
  - id: done
    stop: {}
---
You solve tasks. Follow the gate's conclusion.
```

Nodes run in array order. `gate` routes on the model's reply (case-insensitive match against a route key); `react` loops on tools; `stop` ends the turn; a node may set `next` to jump ahead. Jumps must point forward, and every node must be reachable — dead nodes and cycles are load errors. The old shorthand (`- think: "..."`, `- react: {}` with no `id`) still parses, with generated ids and implicit array order.

Mode-level capability row overrides (top-level front-matter `rows`):

```md
---
description: Files-only mode
rows:
  - id: web
    disabled: true
  - id: browser
    config:
      enabled: false
---
You can read and edit files, but not browse the web.
```

`rows` only overrides rows that actually exist in the loaded bundles: `disabled: true` removes the row and `config` replaces that row's config wholesale (no deep merge). Application order is **profile `rows` / `compose` first, mode `rows` last**, so the mode wins for the same row's config. An unknown row id becomes a compose warning; a duplicate id is applied last-wins and also emits a preset warning; a non-array `rows`, a non-mapping row, a non-object `config`, an empty `id`, a row with neither `disabled` nor `config`, or an unknown row field fails mode load with a `rows[i]` path. On resume, base reads the preset name from the session header and rebuilds the same row overrides, so the tool surface matches the original creation (unless the mode file changed since).

```text
import { getPreset, loadPresets } from '@new-harness/preset'

await loadPresets(home)        // mode definitions
const mode = await getPreset(home, 'locked')
```

CLI:

```sh
npm run chat -- --preset locked
```

Four modes ship built in: `react`, `think-gate`, `plan-execute`, `review-critic`. `getPreset()` and `loadPresets()` fall back to them when no file exists; a same-named file in `<home>/presets/` overrides the built-in, and `deletePreset()` only removes files. `readPresetFile()` returns the built-in source so an editor can start from it.

## Understand the implementation

Front matter is parsed with YAML and validated: `provider`/`model` are non-empty strings, `readOnlyTools` is boolean, `maxSteps` is a positive integer, `tools` accepts `allow`/`deny` string arrays plus a `fallback` of `allow` or `deny` (default `deny`), `approval` accepts command regex `allow`/`deny` arrays, and `rows` is described above. `skeleton` is a non-empty array of nodes: each has an optional `id` (generated as `step1`, `step2`, … when omitted), one node key, and optional common fields — `next`, `provider`, `model`, `tools: { allow?, deny? }`, `maxSteps`. `think` takes a non-empty prompt string; `gate` takes `{ prompt, routes }` with non-empty string values; `react` and `stop` take no options. Load fails with the field path on an unknown node key, a duplicate id, a jump to an unknown or backward node, an unreachable node, or a non-array/empty array. Omitted `skeleton` is one `react` node, so prompt-only presets behave exactly as before. `rows` are applied by `composeHarness()` before rows mount: base first resolves profile overrides, then appends the mode's overrides and calls `resolveComposeRows()` once; resume/reload re-reads the preset named in the session header. The body after front matter is the system prompt and must be non-empty. `base` composes the mode by using its prompt, choosing its route when no explicit route is passed, installing `readOnlyToolsPolicy()` and/or `createToolPolicy()`, filtering the tool schemas the model sees, installing preset approval rules ahead of the host callback, passing `maxSteps` and the skeleton's phases to the loop. A preset without front matter contributes only the prompt, preserving the old contract. The loop runs phases in order per turn; `think` steps advertise no tools and append their prompt to that step's system text.

## Further Exploration

- [`@new-harness/tool-policy`](../../policy/tools/README.md) — guards used by `readOnlyTools` and `tools`.
- [`@new-harness/base`](../../bundle/base/README.md) — applies the mode.
- [`@new-harness/cli`](../../../apps/cli/README.md) — `--preset` selects a mode.

## Model Experience

### What the model sees

The composition mode's system prompt and only the tool schemas that survive its allow/deny policy. A read-only tool set can still call read tools; mutating calls return `blocked by policy`.

### Token effect

Prompt length changes with the mode; fewer tools means fewer schemas. `maxSteps` caps tool loops.

### KV Cache effect

Switching modes changes the system prompt and tool list, so the prefix changes.

## Known Limitations and Deferred Work

- **One mode per harness.** No runtime switching; create a new harness to change mode.
- **No per-mode approval provider.** `approval.allow` / `deny` configure the mounted `ctx.approval` policy; the provider itself stays host policy.
- **Rows only override loaded rows.** A mode's `disabled: false` can override a profile `disabled: true`, but a row that is absent from the bundles is never created; unknown row ids only warn.
- **`config` replaces the whole row config.** Mode rows do not deep-merge; the mode layer only checks that config is an object, and unknown config fields are up to the row's consumer.
- **Duplicate row ids are last-wins.** They are not merged; the warning only reports the duplicate.
- **Resume uses the current mode file.** The session header stores only the preset name; resuming re-parses `<home>/presets/<name>.md`, so editing the file changes the rebuilt capability surface.
- **No preset inheritance.** Modes cannot extend another mode.
- **Name-only validation.** A tool name typo silently yields a blocked or missing tool at call time.

## Dev Note

A preset used to be only text. It now owns the smallest useful mode definition without introducing a second registry: the same file selects prompt, model, tools, and step budget, which is exactly the unit needed for "different agent experiences, same harness".
