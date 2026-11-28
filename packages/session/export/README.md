---
description: "Export a saved session as Markdown: title, messages, tool calls, and tool results, read directly from JSONL."
kind: "package-reference"
---

# @new-harness/session-export

English | [中文](README.zh.md)

## Summary

`@new-harness/session-export` exports one session to Markdown with `exportSession(home, sessionId)`. It reads the JSONL file and sidecar title directly, skipping malformed lines, and renders user/assistant messages, tool calls, and tool results with timestamps.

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
import { exportSession } from '@new-harness/session-export'

const { markdown } = await exportSession(home, 'session-...')
```

CLI:

```sh
npm run chat -- export <id>
npm run chat -- export <id> --out session.md
```

## Understand the implementation

The session id is validated against a safe character set. The file must exist; the title comes from `<id>.meta.json` when present. Events are parsed line by line; invalid JSON or events without `type`/`seq` are skipped. Output starts with a level-one title, a few bullet facts, then one section per user/assistant message; assistant `toolCalls` become bullet lines and `tool/result` events become blockquotes, marked `tool error` when `isError` is true.

## Further Exploration

- [`@new-harness/session-query`](../query/README.md) — search before exporting.
- [`@new-harness/session-persistence-jsonl`](../persistence-jsonl/README.md) — the file format.

## Model Experience

### What the model sees

Nothing; export is a human-facing artifact.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Markdown only.** No JSON/HTML export.
- **No attachments or images.** Content is text.
- **Single session.** No batch export or index.
- **No redaction.** Secrets in messages are exported verbatim.
- **Partial data is silent.** Malformed events are skipped without a report.

## Dev Note

Export is a read-only projection of the file format, not a record replay; that keeps it usable even when the current schema evolves, as long as the event types remain readable.
