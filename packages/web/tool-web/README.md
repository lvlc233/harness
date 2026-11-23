---
description: "Web tools: fetch_url always, web_search when a search backend is supplied. HTTP(S) only, bounded response, HTML converted to text."
kind: "package-reference"
---

# @new-harness/tool-web

English | [中文](README.zh.md)

## Summary

`@new-harness/tool-web` registers `fetch_url` and, optionally, `web_search`. `fetch_url` accepts only `http`/`https`, follows redirects, caps the response at 256 KiB by default, and converts HTML into plain text. `web_search` exists only when the caller supplies a `WebSearch` function; the provider (Tavily, Bing, SearXNG, …) belongs to the host.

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
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { mountWebTools, type WebSearch } from '@new-harness/tool-web'

const ctx = new Context()
await ctx.use(ToolRegistry)
mountWebTools(ctx, {
  search: async (query, limit) => searchProvider(query, limit),
})
```

Model-facing tools:

- `fetch_url { url, maxBytes? }` — `HTTP <status> <content-type>` plus text;
- `web_search { query, limit? }` — only when `search` is provided.

## Understand the implementation

`fetch_url` parses and validates the URL, combines the tool cancellation signal with a 30 s timeout, streams the body up to the byte cap, and marks truncation. HTML detection is by `content-type`; the converter drops scripts/styles/comments, turns block ends into newlines, strips tags, and decodes common entities. `web_search` validates the query, clamps `limit` to 10, and formats one block per result.

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md) — declaration and execution.
- [`@new-harness/base`](../../bundle/base/README.md) — mounts these tools and accepts a `search` backend.

## Model Experience

### What the model sees

One fetch tool and, when configured, one search tool. Fetch returns status and text; search returns title/URL/snippet blocks.

### Token effect

Responses are capped at 256 KiB before conversion; large pages are truncated.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **No search provider built in.** Host must supply one; without it `web_search` is absent.
- **No SSRF protection.** Private addresses and localhost are allowed; approval or a sandbox belongs elsewhere.
- **Rough HTML conversion.** No readability extraction; tables and code blocks lose structure.
- **No JavaScript rendering.** Pages that require a browser return their initial HTML only.
- **No caching or robots policy.** Every call fetches.

## Dev Note

The search seam is a function, not a service: the host decides the provider and credentials, and this package only shapes the tool. That keeps network policy out of the tool.
