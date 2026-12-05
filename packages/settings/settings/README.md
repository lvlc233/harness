---
description: "Persistent host settings at <home>/settings.json: provider, model, and cwd, with strict key validation."
kind: "package-reference"
---

# @new-harness/settings

English | [中文](README.zh.md)

## Summary

`@new-harness/settings` reads and writes `<home>/settings.json`. Only three string keys are allowed — `provider`, `model`, `cwd` — and unknown keys, non-string values, or invalid JSON are errors rather than silently ignored data.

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

await saveSettings(home, { model: 'deepseek-chat' })
await loadSettings(home)
```

CLI:

```sh
npm run chat -- settings
npm run chat -- settings set model deepseek-chat
```

## Understand the implementation

`loadSettings` returns `{}` when the file is absent. Otherwise it parses and validates: the top level must be an object; every key must be one of `SETTING_KEYS`; every value must be a non-empty string. `saveSettings` merges a patch over the current file, validates the result, creates the home directory, and writes pretty JSON. `unsetSetting` removes one key and rewrites the file. Writes go through @new-harness/storage (temp+rename). The CLI reads these settings as defaults for `provider`, `model`, and `cwd`; explicit flags still win.

## Further Exploration

- [`@new-harness/home-paths`](../../util/home-paths/README.md) — where the home lives.

## Model Experience

### What the model sees

Nothing; settings affect which model and prompt the host selects.

### Token effect

Indirect, through the chosen model.

### KV Cache effect

Changing `model` changes which model answers.

## Known Limitations and Deferred Work

- **Three keys only.** No tool policy, approval rules, MCP list, or UI preferences.
- **Strict parsing.** A typo fails the command instead of being ignored.
- **No schema version.** Future formats will need migration.
- **No locking.** Concurrent writers can lose an update.
- **Secrets not here.** API keys stay in environment variables.

## Dev Note

Settings are intentionally strict: a host config that silently ignores a misspelled key is worse than one that refuses to start. The package never stores credentials.
