---
description: "Agent-mode presets: <home>/presets/<name>.md with optional front matter for prompt, model, tool allow/deny, read-only, and max steps."
kind: "package-reference"
---

# @new-harness/preset

English | [中文](README.zh.md)

## Summary

`@new-harness/preset` defines an **agent mode**: a composition skeleton plus a system prompt and optional model route, tool allow/deny, read-only policy, and max steps. Files live in `<home>/presets/<name>.md`; front matter is optional, so older prompt-only presets still work. The base composition applies the mode when it creates the harness.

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
readOnly: true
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

Front matter is parsed with YAML and validated: `provider`/`model` are non-empty strings, `readOnly` is boolean, `maxSteps` is a positive integer, `tools` accepts `allow`/`deny` string arrays plus a `fallback` of `allow` or `deny` (default `deny`), and `approval` accepts command regex `allow`/`deny` arrays. `skeleton` is a non-empty array of nodes: each has an optional `id` (generated as `step1`, `step2`, … when omitted), one node key, and optional common fields — `next`, `provider`, `model`, `tools: { allow?, deny? }`, `maxSteps`. `think` takes a non-empty prompt string; `gate` takes `{ prompt, routes }` with non-empty string values; `react` and `stop` take no options. Load fails with the field path on an unknown node key, a duplicate id, a jump to an unknown or backward node, an unreachable node, or a non-array/empty array. Omitted `skeleton` is one `react` node, so prompt-only presets behave exactly as before. The body after front matter is the system prompt and must be non-empty. `base` composes the mode by using its prompt, choosing its route when no explicit route is passed, installing `readOnlyToolPolicy()` and/or `createToolPolicy()`, filtering the tool schemas the model sees, installing preset approval rules ahead of the host callback, passing `maxSteps` and the skeleton's phases to the loop. A preset without front matter contributes only the prompt, preserving the old contract. The loop runs phases in order per turn; `think` steps advertise no tools and append their prompt to that step's system text.

## Further Exploration

- [`@new-harness/tool-policy`](../../policy/tools/README.md) — guards used by `readOnly` and `tools`.
- [`@new-harness/base`](../../bundle/base/README.md) — applies the mode.
- [`@new-harness/cli`](../../../apps/cli/README.md) — `--preset` selects a mode.

## Model Experience

### What the model sees

The mode's system prompt and only the tool schemas that survive its allow/deny policy. A read-only mode can still call read tools; mutating calls return `blocked by policy`.

### Token effect

Prompt length changes with the mode; fewer tools means fewer schemas. `maxSteps` caps tool loops.

### KV Cache effect

Switching modes changes the system prompt and tool list, so the prefix changes.

## Known Limitations and Deferred Work

- **One mode per harness.** No runtime switching; create a new harness to change mode.
- **No per-mode approval provider.** `approval.allow` / `deny` configure the mounted `ctx.approval` policy; the provider itself stays host policy.
- **No per-mode plugins or skills.** Those remain global to the home.
- **No preset inheritance.** Modes cannot extend another mode.
- **Name-only validation.** A tool name typo silently yields a blocked or missing tool at call time.

## Dev Note

A preset used to be only text. It now owns the smallest useful mode definition without introducing a second registry: the same file selects prompt, model, tools, and step budget, which is exactly the unit needed for "different agent experiences, same harness".
