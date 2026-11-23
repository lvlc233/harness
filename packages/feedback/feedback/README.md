---
description: "Append user feedback to <home>/feedback.jsonl and expose a feedback tool with an optional 1–5 rating."
kind: "package-reference"
---

# @new-harness/feedback

English | [中文](README.zh.md)

## Summary

`@new-harness/feedback` appends feedback entries to `<home>/feedback.jsonl` and registers a `feedback` tool. Each line is `{ at, sessionId?, message, rating? }`; reading skips malformed lines. The tool validates a non-empty message and an optional integer rating from 1 to 5.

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
import { appendFeedback, mountFeedbackTool, readFeedback } from '@new-harness/feedback'

await appendFeedback(home, 'clear answer', { sessionId, rating: 5 })
await readFeedback(home)
mountFeedbackTool(ctx, { home, sessionId })
```

The tool takes `{ message, rating? }`.

## Understand the implementation

`appendFeedback` trims the message, records `Date.now()` (injectable for tests), and appends one JSON line. `readFeedback` returns entries in file order and silently skips lines that do not parse or lack a numeric `at`/string `message`. The tool maps validation failures to `isError` results through the tools registry.

## Further Exploration

- [`@new-harness/cli`](../../../apps/cli/README.md) — the tool is available in chat.
- [`@new-harness/storage`](../../storage/storage/README.md) — atomic JSON files, a different format.

## Model Experience

### What the model sees

A `feedback` tool and a confirmation with the timestamp. It is never asked to read the file back.

### Token effect

One tool call.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Append-only file.** No deduplication, editing, or deletion.
- **No analysis.** Nothing aggregates ratings or exports reports.
- **Session id is opaque.** No foreign-key validation against saved sessions.
- **No upload.** Feedback stays local.
- **Model-initiated.** The person must ask the model to record it, unless a host adds a direct button.

## Dev Note

Feedback is intentionally a tiny append-only log: enough to collect signal without building a product analytics pipeline. A host can read the file directly.
