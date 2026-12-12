---
description: "Derive a short session title from the first user message and persist it when no explicit title exists."
kind: "package-reference"
---

# @new-harness/session-title

English | [中文](README.zh.md)

## Summary

`@new-harness/session-title` provides `deriveTitle(text, max)` and `watchAutoTitle(ctx, { home, record, persistence, onSettled?, onError })`. The watcher waits for the first `user/message`, flattens and truncates it, and writes it to the session sidecar — but only when no title is already set. The optional `onSettled(title | undefined)` fires once after that write settles (written, skipped, or failed), so hosts and tests can wait for completion instead of polling the sidecar. `onError` is **required**: writing a title is a side-channel write nobody awaits, so a failure must neither become an unhandled rejection that takes the host down nor be swallowed — a read failure, a write failure, or a session whose write ownership has moved to another instance all leave through it.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations](#known-limitations)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

```text
import { watchAutoTitle } from '@new-harness/session-title'

watchAutoTitle(ctx, { home, record, persistence })
```

`base` calls it automatically when no explicit `title` is provided.

## Understand the implementation

`deriveTitle` collapses whitespace to single spaces, trims, and appends `…` when over the limit (default 60). The watcher subscribes to `record/append`, ignores everything except the first `user/message` on the given record, reads the sidecar before writing, and only writes when `title` is absent. Writing is asynchronous and best-effort; a failure does not affect the turn.

## Further Exploration

- [`@new-harness/session-persistence-jsonl`](../persistence-jsonl/README.md) — sidecar metadata and `setTitle`.
- [`@new-harness/cli`](../../../apps/cli/README.md) — `sessions` displays the title.

## Model Experience

### What the model sees

Nothing; the title is host metadata.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations

- **First message only.** A long, vague first message becomes a vague title.
- **No model summarization.** It is a truncation, not a generated title.
- **Async write.** A crash immediately after the first message may leave no title.
- **No rename command.** Titles are changed by editing the sidecar or setting `--title`.
- **No deduplication.** Two sessions with the same first message get the same title.

## Dev Note

The package exists so the base composition does not embed title policy. Hosts that want AI-generated titles can replace the watcher without touching persistence.
