---
description: "Deterministic history compaction: prune old tool results, truncate long messages, and drop the oldest prefix under a character budget, without calling a model."
kind: "package-reference"
---

# @new-harness/compaction-basic

English | [中文](README.zh.md)

## Summary

`@new-harness/compaction-basic` exports `compactMessages(messages, options)`. When the history exceeds `maxChars`, it first replaces old tool results with a placeholder, then truncates old message bodies, and finally drops the oldest prefix behind an omission marker. The recent messages are kept intact, tool-call pairing is preserved, and no model call is made.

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
import { compactMessages } from '@new-harness/compaction-basic'

const compacted = compactMessages(messages, {
  maxChars: 24_000,
  keepRecentMessages: 8,
  truncateTo: 200,
})
```

`messages` are `LlmMessage` values; the function returns the original array when nothing is needed.

## Understand the implementation

1. **Budget check** — sizes are content length plus assistant tool-call names and arguments. Under budget, the input array is returned unchanged.
2. **Tool pruning** — older tool messages become `[tool result pruned: N chars]`, keeping `toolCallId` so the provider still sees a result for every call.
3. **Truncation** — older non-tool messages keep their head and tail with an omitted-character count.
4. **Prefix drop** — if still over budget, the oldest messages are dropped until it fits; a leading orphaned tool message is dropped too, and one user marker `[Earlier conversation omitted: N messages]` is prepended.

## Further Exploration

- [`@new-harness/loop`](../../agent/loop/README.md) — applies `LoopBinding.compact` before assembly.
- [`@new-harness/base`](../../bundle/base/README.md) — wires this package with `maxHistoryChars`.

## Model Experience

### What the model sees

The same conversation shape, with old tool results replaced, long old messages shortened, or an omission marker at the front. Recent messages and all tool-call ids remain.

### Token effect

Bounded history; the budget is a character estimate, not provider tokens.

### KV Cache effect

Changing old content invalidates the cached prefix from the first edited message onward.

## Known Limitations and Deferred Work

- **No summarization.** Nothing is rewritten by a model; dropped content is gone.
- **Character budget, not tokens.** The estimate is provider-independent and approximate.
- **Recent window is message-count based.** A few huge recent messages can still exceed the budget.
- **Protocol-shape preservation only.** The result is valid history shape, not necessarily semantically sufficient.

## Dev Note

Compaction is a pure function so the loop and tests can call it without a service. A model-based summarizer can be added later as another function with the same signature.
