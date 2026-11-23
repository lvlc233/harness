---
description: "Agent-mode presets: <home>/presets/<name>.md with optional front matter for prompt, model, tool allow/deny, read-only, and max steps."
kind: "package-reference"
---

# @new-harness/preset

English | [中文](README.zh.md)

## Summary

`@new-harness/preset` defines an **agent mode**: a system prompt plus optional model route, tool allow/deny, read-only policy, and max steps. Files live in `<home>/presets/<name>.md`; front matter is optional, so older prompt-only presets still work. The base composition applies the mode when it creates the harness.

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

```text
import { getPreset, loadPresets } from '@new-harness/preset'

await loadPresets(home)        // mode definitions
const mode = await getPreset(home, 'locked')
```

CLI:

```sh
npm run chat -- --preset locked
```

## Understand the implementation

Front matter is parsed with YAML and validated: `provider`/`model` are non-empty strings, `readOnly` is boolean, `maxSteps` is a positive integer, `tools` accepts `allow`/`deny` string arrays plus a `fallback` of `allow` or `deny` (default `deny`), and `approval` accepts command regex `allow`/`deny` arrays. The body after front matter is the system prompt and must be non-empty. `base` composes the mode by using its prompt, choosing its route when no explicit route is passed, installing `readOnlyToolPolicy()` and/or `createToolPolicy()`, filtering the tool schemas the model sees, installing preset approval rules ahead of the host callback, and passing `maxSteps` to the loop. A preset without front matter contributes only the prompt, preserving the old contract.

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
- **No per-mode approvals.** `readOnly` and tool allow/deny only; shell approval stays host policy.
- **No per-mode plugins or skills.** Those remain global to the home.
- **No preset inheritance.** Modes cannot extend another mode.
- **Name-only validation.** A tool name typo silently yields a blocked or missing tool at call time.

## Dev Note

A preset used to be only text. It now owns the smallest useful mode definition without introducing a second registry: the same file selects prompt, model, tools, and step budget, which is exactly the unit needed for "different agent experiences, same harness".
