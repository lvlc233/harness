---
description: "Cross-session search over saved JSONL: stream each session file line by line and case-insensitively (or by regex) match the title and user/assistant/tool text, with bounded hits and malformed-line reporting."
kind: "package-reference"
---

# @new-harness/session-query

English | [中文](README.zh.md)

## Summary

`@new-harness/session-query` exports `searchSessions(home, query, options)`. The session files `sessions/*.jsonl` are the only source: each search streams every candidate file line by line, parses only the `user/message`, `assistant/message` and `tool/result` text events (plus the header title), and matches their text. It returns `{ sessionId, title?, matches: [{ seq, type, snippet }], updatedAt?, skippedLines?, error? }` and builds no index or cache — nothing is written to disk and nothing survives the call.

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
import { searchSessions } from '@new-harness/session-query'

const results = await searchSessions(home, 'needle', { limit: 50 })
// [{ sessionId: 'a', title: 'Alpha', matches: [{ seq: 0, type: 'user', snippet: '…needle…' }], updatedAt }]
```

Options: `limit` (total matches across sessions, default 50), `perSession` (per-session cap, default 5), `snippetLength` (default 160, clamped to 40–1000), `regex` (literal by default; regex is case-insensitive). Empty queries, invalid `limit` values and invalid regexes throw.

## Understand the implementation

Sessions are ordered by file `mtime` newest first. For each session the scanner opens a read stream and walks lines with `readline`: the first line is the header and only `session.title` is taken; every other non-empty line is inspected by its `"type"` prefix (which sits in the first 80 characters of the event line). Only the three message events are parsed with `JSON.parse`. `request/header`, `request/snapshot`, `assistant/attempt`, `turn/start`, `step/*` and every other lifecycle line are skipped without parsing once their type prefix and closing brace show a complete event.

The scan stops being lazy at `limit`: sessions are scanned newest first, and once the total hit count reaches `limit` the remaining files are not opened. Within a session the title hit comes first (`seq: -1`), then event hits in file order (ascending seq), and both share the `perSession` cap.

Titles come from the session header's `session.title` only; there is no metadata sidecar. Malformed JSONL lines never abort the search: they are skipped and counted in that session's `skippedLines`. If the whole session file cannot be read, the session still appears as `{ matches: [], error }` instead of silently disappearing. Matching is case-insensitive literal substring matching; `regex: true` compiles the query with `i`.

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

## Known Limitations

- **Every search re-reads every scanned session file.** There is no index or cache: cost is the extracted text of the files visited, and the visited set is bounded only by `limit` and file order.
- **A lifecycle line is still read into memory as one line.** It is not parsed; only the header and the three message events become objects.
- **A corrupt lifecycle line that still ends with `}` is skipped without being counted.** Truncated and non-event lines are parsed once and counted in `skippedLines`.
- **No relevance ranking.** Results follow session time and seq, not relevance.
- **Text fields only.** IDs, timestamps, metadata and image/attachment references are not searched.
- **Approximate snippets.** Complex regexes can shift the window; snippets are single-line and hard-capped.
- **Malformed lines are only counted.** Line numbers/contents are not returned, to keep corrupted text out of the JSON; read the file directly when diagnosing per-line corruption.
- **Title and event hits share the per-session cap**, so a small `perSession` can let a title crowd out event hits.

## Dev Note

The search is a read-only projection of the session files: it keeps no derived state between calls, so a session edited or deleted between two searches is simply seen as it is. Skipping lifecycle lines by their type prefix keeps large `request/snapshot` payloads out of `JSON.parse` without changing which text is searchable; malformed logs choose "skip and report" instead of throwing, because one bad line should not make the whole home unsearchable, but it must not silently disappear either.
