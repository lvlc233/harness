---
description: "Cross-session search over saved JSONL: case-insensitive literal (or regex) matches in titles and user/assistant/tool text, with bounded hits and malformed-line reporting."
kind: "package-reference"
---

# @new-harness/session-query

English | [中文](README.zh.md)

## Summary

`@new-harness/session-query` exports `searchSessions(home, query, options)`. It reads `sessions/*.jsonl` and title sidecars directly, matches explicit titles and user/assistant/tool result text, and returns `{ sessionId, title?, matches: [{ seq, type, snippet }], updatedAt?, skippedLines?, error? }`. It creates no context or record and keeps no index.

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

const results = await searchSessions(home, 'needle', { limit: 50 })
// [{ sessionId: 'a', title: 'Alpha', matches: [{ seq: 0, type: 'user', snippet: '…needle…' }], updatedAt }]
```

Options: `limit` (total matches across sessions, default 50), `perSession` (per-session cap, default 5), `snippetLength` (default 160, clamped to 40–1000), `regex` (literal by default; regex is case-insensitive). Empty queries, invalid `limit` values and invalid regexes throw.

## Understand the implementation

Sessions are scanned newest-mtime first and scanning stops once `limit` is reached. Titles come from the `<id>.meta.json` sidecar first, then fall back to the session header's `session.title`; a title hit is `{ seq: -1, type: 'title' }`, and event hits are in seq order. The snippet flattens the source to one line, crops around the hit position, and is length-bounded.

Malformed JSONL lines never abort the search: they are skipped and counted in that session's `skippedLines`. If the whole file cannot be read, the session still appears as `{ matches: [], error }` instead of silently disappearing. Matching is case-insensitive literal substring matching; `regex: true` compiles the query with `i`.

## Further Exploration

- [`@new-harness/session-persistence-jsonl`](../persistence-jsonl/README.md) — writes and restores these files.
- [`@new-harness/host-api`](../../host/api/README.md) — `GET /api/sessions/search`.
- [`@new-harness/cli`](../../../apps/cli/README.md) — `sessions search <query>` and `search <query>`.

## Model Experience

### What the model sees

Nothing directly; the CLI/Web shows hits to a human. A higher layer may turn results into model context, but this package registers no tools.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **No index.** Every query scans all session files; a large home is slow.
- **No relevance ranking.** Results follow session time and seq, not relevance.
- **Text fields only.** IDs, timestamps, metadata and image/attachment references are not searched.
- **Approximate snippets.** Complex regexes can shift the window; snippets are single-line and hard-capped.
- **Malformed lines are only counted.** Line numbers/contents are not returned, to keep corrupted text out of the JSON; read the file directly when diagnosing per-line corruption.
- **Title and event hits share the per-session cap**, so a small `perSession` can let a title crowd out event hits.

## Dev Note

The package reads the on-disk format instead of restoring a record because search should be cheap and side-effect free. Malformed logs choose "skip and report" instead of throwing: one bad line should not make the whole home unsearchable, but it must not silently disappear either.
