---
description: "Agent tools to search and list saved sessions in the harness home, with bounded results."
kind: "package-reference"
---

# @new-harness/tool-session

English | [中文](README.zh.md)

## Summary

`@new-harness/tool-session` registers `session_search` and `session_list`. Search reads saved JSONL sessions and returns matching session ids, timestamps, and excerpts; list returns recent sessions with titles or previews. Both cap results (default 20, max 50) and never restore or switch the current session.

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
import { mountSessionTools } from '@new-harness/tool-session'

mountSessionTools(ctx, { home })
```

- `session_search { query, limit? }` — literal search over saved messages and titles;
- `session_list { limit? }` — most recent sessions first.

## Understand the implementation

`session_search` delegates to `searchSessions(home, query, { limit })` and formats each session's `matches` as `sessionId  title  time  type:seq` plus a whitespace-collapsed snippet; results with malformed lines or read failures show `skippedLines`/`error`. `session_list` delegates to `listSessions(home)`, slices to the limit, and prints `id  updatedAt  title|preview`. Limits accept positive integers up to 50; anything else falls back to the default. The tools are read-only; they do not touch the current record.

## Further Exploration

- [`@new-harness/session-query`](../query/README.md) — the search implementation.
- [`@new-harness/session-persistence-jsonl`](../persistence-jsonl/README.md) — session storage.
- [`@new-harness/cli`](../../../apps/cli/README.md) — the human-facing `sessions`/`search` commands.

## Model Experience

### What the model sees

Compact text lines: session id, time, and a snippet or title. It can then ask the user to resume a session, but cannot switch by itself.

### Token effect

Bounded by limit; each hit is a few lines.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **No restore.** The model cannot load another session's full history into context.
- **Literal search.** No regex, ranking, or semantic search.
- **Excerpt only.** The full matching message is not returned.
- **No access control.** Any session in the home is searchable.
- **Synchronous file scan.** Large homes make searches slower.

## Dev Note

This is a read-only recall surface, deliberately weaker than resume: the agent can point at prior work without silently inheriting a different history.
