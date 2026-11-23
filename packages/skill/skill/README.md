---
description: "Load skills from <home>/skills/*/SKILL.md and expose skill_list / skill_load so the model pulls instructions on demand."
kind: "package-reference"
---

# @new-harness/skill

English | [中文](README.zh.md)

## Summary

`@new-harness/skill` discovers `<home>/skills/<name>/SKILL.md`, parses optional front matter, and registers `skill_list` and `skill_load`. Skill bodies are not injected into the system prompt; the model lists them and loads one when needed, keeping idle context small.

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
import { loadSkills, mountSkillTools } from '@new-harness/skill'

const skills = await loadSkills(join(home, 'skills'))
mountSkillTools(ctx, skills)
```

`SKILL.md` can start with front matter:

```text
---
name: pdf-tools
description: Use when handling PDFs
---

# PDF tools
...
```

Model-facing tools:

- `skill_list {}` — names and descriptions;
- `skill_load { name }` — the body of one skill.

## Understand the implementation

`loadSkills` reads subdirectories that contain `SKILL.md`, parses `---` front matter as `key: value`, strips surrounding quotes, and falls back to the directory name for `name` and the first body line for `description`. Empty files are skipped. Duplicate names keep the sorted first. `mountSkillTools` keeps a name→skill map and returns the body as tool text.

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md) — declaration and execution.
- [`@new-harness/base`](../../bundle/base/README.md) — loads `<home>/skills` by default.

## Model Experience

### What the model sees

Two tools. `skill_list` returns a compact index; `skill_load` returns the full body of the chosen skill as a tool result.

### Token effect

Only loaded skills enter the context; the index costs one line per skill.

### KV Cache effect

Loading appends a tool message; the prefix stays stable.

## Known Limitations and Deferred Work

- **No automatic selection.** The model must call `skill_list` and `skill_load`; nothing ranks skills by task.
- **Simple front matter.** Only flat `key: value` pairs; no nested YAML or lists.
- **Body returned whole.** No chunking or partial load.
- **No validation.** Unknown keys are ignored; missing descriptions fall back silently.
- **No execution.** A skill is text; tools it mentions must already exist.

## Dev Note

Skills are loaded on demand rather than registered as context sections; that keeps many installed skills from crowding every prompt. A future selector could preload likely skills, but it would belong above this package.
