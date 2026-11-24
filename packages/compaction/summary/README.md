---
description: "LLM-based compaction: summarize the old prefix into one user message, keep the recent messages intact, and fall back to deterministic compaction on failure."
kind: "package-reference"
---

# @new-harness/compaction-summary

English | [中文](README.zh.md)

## Summary

`@new-harness/compaction-summary` exports `createSummarizingCompactor({ llm, route, maxChars, keepRecentMessages, summaryMaxChars })`. When history exceeds the budget, it finds the most recent user-message boundary, asks the model to summarize everything before it, and returns `[summary, ...recent]`. If the model call fails, it falls back to deterministic `@new-harness/compaction-basic` behavior.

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
import { createSummarizingCompactor } from '@new-harness/compaction-summary'

const compact = createSummarizingCompactor({ llm: ctx.llm, route, maxChars: 24_000 })
```

In `base`:

```ts
await createHarness({ compaction: 'summary' })
```

## Understand the implementation

The compactor estimates size from content plus assistant tool-call names/arguments. If under budget it returns the input unchanged and makes no model call. Otherwise it starts at `length - keepRecentMessages` and advances to the next `user` message, so the old prefix is a complete history and the recent window never starts with an orphan tool result. The request is a system instruction plus the old messages; the reply is trimmed to `summaryMaxChars` and becomes a single user message prefixed `[Summary of earlier conversation]`. Empty replies, no user boundary, or any thrown error use the deterministic fallback.

## Further Exploration

- [`@new-harness/compaction-basic`](../basic/README.md) — the deterministic fallback.
- [`@new-harness/loop`](../../agent/loop/README.md) — where `compact` runs (it may be async).

## Model Experience

### What the model sees

A summarized prefix as one user message, followed by the recent messages verbatim. The summary request itself is not part of the session history.

### Token effect

Trades old tokens for a bounded summary; the summary call costs one extra model request when compaction happens.

### KV Cache effect

The summary replaces the cached prefix; later turns cache from the new prefix.

## Known Limitations and Deferred Work

- **One summary call.** No iterative or hierarchical summary across very long sessions.
- **Summary can lose detail.** The prompt asks for decisions/paths/tasks, but the model decides.
- **No citations.** The summary does not reference original message ids.
- **No retry.** A failed call falls back rather than retrying.
- **Uses the same route.** No cheaper model for summarization.

## Dev Note

The compactor is a function, so the loop stays policy-free. It only needs a structural `call()` interface, which keeps the package testable without a real provider.
