---
description: "System-prompt presets stored as <home>/presets/<name>.md: load, validate names, and fail loudly when a preset is missing."
kind: "package-reference"
---

# @new-harness/preset

English | [中文](README.zh.md)

## Summary

`@new-harness/preset` reads system-prompt presets from `<home>/presets/<name>.md`. `loadPresets(home)` lists non-empty presets; `getPreset(home, name)` returns one or throws with the available names. Preset names are restricted to letters, digits, dots, underscores, and hyphens, and may not contain `..`.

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

```text
import { getPreset, loadPresets } from '@new-harness/preset'

await loadPresets(home)        // [{ name: 'coder', content, path }]
const preset = await getPreset(home, 'coder')
```

CLI:

```sh
npm run chat -- --preset coder
```

## Understand the implementation

`loadPresets` reads `.md` files, trims content, and skips empty ones; other extensions are ignored. `getPreset` validates the name, reads the file, rejects empty content, and on `ENOENT` lists available preset names in the error. The preset is plain text: it replaces the default system prompt, and carries no tools, model, or session settings.

## Further Exploration

- [`@new-harness/base`](../../bundle/base/README.md) — uses the preset as the `harness` system section.
- [`@new-harness/cli`](../../../apps/cli/README.md) — exposes `--preset`.

## Model Experience

### What the model sees

The preset text as its system prompt instead of the built-in default. Instructions from `AGENTS.md` still apply after it.

### Token effect

The preset replaces, not appends to, the default prompt.

### KV Cache effect

A different preset changes the cached prefix.

## Known Limitations and Deferred Work

- **Text only.** No model, tool, temperature, or session defaults in a preset.
- **Whole prompt replacement.** No layering or inheritance between presets.
- **No front matter.** The file is used verbatim.
- **Manual selection.** No automatic preset choice per task.
- **No listing command.** `loadPresets` is available to hosts, but the CLI has no `presets` command yet.

## Dev Note

The package is a file reader, not a prompt engine. Keeping presets as plain text means a host can show them, diff them, and edit them without a schema.
