---
description: "Cross-session search over saved JSONL: case-insensitive literal (or regex) matches in titles and user/assistant/tool text, with bounded hits and malformed-line reporting."
kind: "package-reference"
---

# @new-harness/session-query

English | [中文](README.zh.md)

## Summary

`@new-harness/session-query` exports `searchSessions(home, query, options)`. It parses `sessions/*.jsonl` into a per-home, in-memory, lazily built index, matches the session header title and user/assistant/tool result text, and returns `{ sessionId, title?, matches: [{ seq, type, snippet }], updatedAt?, skippedLines?, error? }`. The index is invalidated per file by `mtime + size`, so a repeated query only stats files and re-parses the ones that changed. It creates no context or record, and the index is never written to disk.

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

Two diagnostics helpers expose the index: `sessionIndexStats(home)` returns `{ home, sessions, parses, reuses }` (how many files were parsed vs. served from cache), and `clearSessionIndex(home?)` drops one home's index or all of them.

## Understand the implementation

The index is built lazily, one file at a time, in the same newest-mtime-first order the query needs. A query does one `readdir` plus one `stat` per `sessions/*.jsonl` (needed for ordering and for invalidation), then matches against the cached text entries. Only files whose `mtime`/`size` pair changed are re-read and re-parsed; the rest reuse the cache. Sessions that disappeared from the directory are dropped from the index, and a query stops building beyond the point where `limit` is reached — so a `limit`-bounded query never parses unvisited files.

Titles come from the session header's `session.title` only. The legacy `<id>.meta.json` title sidecar is not read and there is no fallback to it.

Malformed JSONL lines never abort the search: they are skipped and counted in that session's `skippedLines`. If the whole file cannot be read, the session still appears as `{ matches: [], error }` instead of silently disappearing, and that error record is cached under the same `mtime`/`size` key (a changed file gets retried). Matching is case-insensitive literal substring matching; `regex: true` compiles the query with `i`.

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

- **The index lives in memory and is not persisted.** Every process rebuilds it after a restart; nothing is shared between processes.
- **No size bound.** Every parsed session keeps its matched text in memory; a large home grows the heap until the process exits (`clearSessionIndex()` is the escape hatch).
- **`mtime + size` can miss same-size rewrites within the filesystem's timestamp granularity.** Call `clearSessionIndex(home)` to force a rebuild when that matters.
- **No relevance ranking.** Results follow session time and seq, not relevance.
- **Text fields only.** IDs, timestamps, metadata and image/attachment references are not searched.
- **Approximate snippets.** Complex regexes can shift the window; snippets are single-line and hard-capped.
- **Malformed lines are only counted.** Line numbers/contents are not returned, to keep corrupted text out of the JSON; read the file directly when diagnosing per-line corruption.
- **Title and event hits share the per-session cap**, so a small `perSession` can let a title crowd out event hits.

## Dev Note

The package reads the on-disk format instead of restoring a record because search should be cheap and side-effect free. Malformed logs choose "skip and report" instead of throwing: one bad line should not make the whole home unsearchable, but it must not silently disappear either.
