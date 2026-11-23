---
description: "Cross-session search over saved JSONL: match user, assistant, tool-result text and explicit titles, with literal or regex queries."
kind: "package-reference"
---

# @new-harness/session-query

English | [中文](README.zh.md)

## Summary

`@new-harness/session-query` exports `searchSessions(home, query, options)`. It reads `sessions/*.jsonl` and the sidecar metadata directly, matches user/assistant/tool-result text and explicit titles, and returns hits with session id, title, kind, seq, excerpt, and file time. No context or record is created; no index is kept.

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
import { searchSessions } from '@new-harness/session-query'

const hits = await searchSessions(home, 'needle', { regex: false, limit: 50 })
```

Each hit is `{ sessionId, title?, kind, seq, excerpt, updatedAt }`, where `kind` is `user`, `assistant`, `tool`, or `title`.

## Understand the implementation

Sessions are sorted by file mtime, newest first. For each file, the sidecar `<id>.meta.json` supplies the title; the JSONL lines supply events. Malformed lines are skipped. The default matcher is a case-insensitive literal substring; `regex: true` compiles the query with the `i` flag. Excerpts keep about 50 characters before and 70 after the match, flattened to one line. Limits apply per session and in total.

## Further Exploration

- [`@new-harness/session-persistence-jsonl`](../persistence-jsonl/README.md) — writes and restores these files.
- [`@new-harness/cli`](../../../apps/cli/README.md) — exposes `search <query>`.

## Model Experience

### What the model sees

Nothing directly; the CLI shows hits to the human. A future tool could expose the same results to the model.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **No index.** Every query scans every session file.
- **No ranking.** Hits are ordered by session time, then event order, not relevance.
- **Text fields only.** IDs, timestamps, and metadata are not searched.
- **Excerpts are approximate.** Regex matches may shift the window if the pattern is expensive or unusual.
- **No pagination.** Only a total and per-session cap.

## Dev Note

The package reads the on-disk format directly instead of restoring records, because search should stay cheap and side-effect free. When a query needs full history semantics, restore the record through persistence instead.
