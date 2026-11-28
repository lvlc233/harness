---
description: "Persistent memory notes at <home>/memory.jsonl with memory_add, memory_search, memory_list."
kind: "package-reference"
---

# @new-harness/memory

English | [中文](README.zh.md)

## Summary

`@new-harness/memory` appends durable notes to `<home>/memory.jsonl` and registers `memory_add`, `memory_search`, and `memory_list`. Search is a case-insensitive literal match over text and tags; results are newest first. Notes survive sessions because the file survives.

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
import { addMemory, loadMemory, mountMemoryTools, searchMemory } from '@new-harness/memory'

await addMemory(home, 'uses pnpm', { tags: ['build'] })
await searchMemory(home, 'pnpm')
mountMemoryTools(ctx, { home })
```

- `memory_add { text, tags? }`;
- `memory_search { query, limit? }` — default 20, max 50;
- `memory_list {}` — newest 50.

## Understand the implementation

`addMemory` trims the text, records a timestamp, and appends one JSON line; tags are optional. `loadMemory` returns valid entries in file order and skips malformed lines. `searchMemory` lowercases both sides, matches text or any tag, and reverses the result so recent notes come first. The tools format entries as `ISO time [tags] text`.

## Further Exploration

- [`@new-harness/goal`](../../goal/goal/README.md) — one goal with steps, a planning artifact.
- [`@new-harness/tool-session`](../../session/tool-session/README.md) — searching past conversations, a different corpus.

## Model Experience

### What the model sees

Three tools and compact note lines. It decides what is worth remembering; nothing is injected automatically.

### Token effect

Search/list are capped; notes are not added to the system prompt.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Literal search.** No embeddings, ranking, or fuzzy matching.
- **Append-only.** No edit, delete, or deduplication.
- **No injection.** The model must call `memory_search`; it can forget the memory exists.
- **Shared home.** Every session using this home sees the same notes.
- **No secrets policy.** Users must avoid storing keys.

## Dev Note

Memory is a plain append-only file, deliberately outside the prompt assembler: persistence is cheap, and automatic injection would make every turn pay for notes the model may not need.
