---
description: "Persistent host settings at <home>/settings.json: provider, model, preset, and cwd, with strict key validation."
kind: "package-reference"
---

# @new-harness/settings

English | [中文](README.zh.md)

## Summary

`@new-harness/settings` reads and writes `<home>/settings.json`. Only four string keys are allowed — `provider`, `model`, `preset`, `cwd` — and unknown keys, non-string values, or invalid JSON are errors rather than silently ignored data.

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
import { loadSettings, saveSettings, unsetSetting } from '@new-harness/settings'

await saveSettings(home, { model: 'deepseek-chat', preset: 'coder' })
await loadSettings(home)
await unsetSetting(home, 'preset')
```

CLI:

```sh
npm run chat -- settings
npm run chat -- settings set model deepseek-chat
npm run chat -- settings unset preset
```

## Understand the implementation

`loadSettings` returns `{}` when the file is absent. Otherwise it parses and validates: the top level must be an object; every key must be one of `SETTING_KEYS`; every value must be a non-empty string. `saveSettings` merges a patch over the current file, validates the result, creates the home directory, and writes pretty JSON. `unsetSetting` removes one key and rewrites the file. Writes go through @new-harness/storage (temp+rename). The CLI reads these settings as defaults for `provider`, `model`, `preset`, and `cwd`; explicit flags still win.

## Further Exploration

- [`@new-harness/preset`](../../preset/preset/README.md) — preset files referenced by the setting.
- [`@new-harness/home-paths`](../../util/home-paths/README.md) — where the home lives.

## Model Experience

### What the model sees

Nothing; settings affect which model and prompt the host selects.

### Token effect

Indirect, through the chosen preset/model.

### KV Cache effect

Changing `preset` changes the system prompt prefix.

## Known Limitations and Deferred Work

- **Four keys only.** No tool policy, approval rules, MCP list, or UI preferences.
- **Strict parsing.** A typo fails the command instead of being ignored.
- **No schema version.** Future formats will need migration.
- **No locking.** Concurrent writers can lose an update.
- **Secrets not here.** API keys stay in environment variables.

## Dev Note

Settings are intentionally strict: a host config that silently ignores a misspelled key is worse than one that refuses to start. The package never stores credentials.
