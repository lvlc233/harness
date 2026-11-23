---
description: "Load AGENTS.md files from the working directory and its ancestors, ordered from farthest to nearest, with size and depth caps."
kind: "package-reference"
---

# @new-harness/agent-instructions

English | [中文](README.zh.md)

## Summary

`@new-harness/agent-instructions` reads `AGENTS.md` from the working directory and its ancestors. Files are returned farthest-ancestor first, so the nearest file appears last and can refine earlier rules. Single-file and total byte caps keep a large repository from flooding the system prompt.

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
import { formatInstructions, loadInstructions } from '@new-harness/agent-instructions'

const files = await loadInstructions(process.cwd())
const text = formatInstructions(files)
```

`formatInstructions()` wraps each file as `# Instructions from <path>` followed by its content, so a system prompt shows where each rule came from.

## Understand the implementation

`ancestors(cwd, maxDepth)` walks up to the filesystem root or the depth cap and reverses the list. Each candidate `AGENTS.md` is read; missing files are skipped, empty files are ignored, and a file over `maxFileBytes` (32 KiB default) is skipped. Reading stops when `maxTotalBytes` (64 KiB default) would be exceeded.

## Further Exploration

- [`@new-harness/base`](../../bundle/base/README.md) — registers the formatted text as the `project-instructions` section.
- [`@new-harness/context`](../../core/context/README.md) — section ordering and interpolation.

## Model Experience

### What the model sees

The instruction text inside a system section, after the base harness prompt. Each file is labeled with its path.

### Token effect

The text is sent on every step; the byte caps bound it.

### KV Cache effect

Stable instructions form part of the cached prefix.

## Known Limitations and Deferred Work

- **AGENTS.md only.** No `CLAUDE.md`, `.cursorrules`, or other conventions.
- **Ancestors only.** Sibling or nested project instructions outside the cwd chain are not read.
- **No ignore rules.** A parent repository's AGENTS.md is included even if the task is unrelated.
- **Byte caps, not tokens.** The limit is a rough proxy.
- **Overrides are prose.** The nearest file appears last; the model must infer precedence.

## Dev Note

Loading is separate from mounting: the base composition decides whether to read instructions, and the context registry owns ordering. That keeps the loader usable by a future Web host with a different cwd.
