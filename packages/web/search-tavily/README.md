---
description: "Tavily-backed WebSearch: POST /search, map title/url/content to the harness search shape, with no SDK dependency."
kind: "package-reference"
---

# @new-harness/search-tavily

English | [中文](README.zh.md)

## Summary

`@new-harness/search-tavily` exports `createTavilySearch(options)`, which returns a `WebSearch` function for `@new-harness/tool-web`. It calls Tavily's `/search` endpoint with a plain `fetch`, maps `{ title, url, content }` to `{ title, url, snippet }`, and reads `TAVILY_API_KEY` by default.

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
import { createTavilySearch } from '@new-harness/search-tavily'

const harness = await createHarness({
  search: createTavilySearch(), // reads TAVILY_API_KEY
})
```

The CLI and web host attach it automatically when `TAVILY_API_KEY` is set.

## Understand the implementation

The factory captures options but does not validate the key; the first call reads `options.apiKey ?? process.env.TAVILY_API_KEY` and fails with `TAVILY_API_KEY is not set` if absent. It posts `{ api_key, query, max_results, search_depth: 'basic' }` with a 20 s timeout, rejects non-2xx responses with the status and a short body, and clamps nothing else — the tool already clamps `limit` to 10.

## Further Exploration

- [`@new-harness/tool-web`](../tool-web/README.md) — the `web_search` tool that consumes this function.
- [`@new-harness/base`](../../bundle/base/README.md) — its `search` option.

## Model Experience

### What the model sees

Through `web_search`: title, URL, and snippet blocks. The provider choice is invisible.

### Token effect

Snippets are returned as-is; `limit` bounds the count.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Tavily-specific.** No other search vendors; the shape is the generic `WebSearch` seam.
- **Key only from env/options.** No OAuth, account, or per-session key.
- **No retry.** A transient failure surfaces to the model.
- **No caching.** Identical queries hit the API again.
- **`search_depth: 'basic'` fixed.** No advanced or news options.

## Dev Note

This package exists so the search vendor stays outside the tool: `tool-web` owns the schema and formatting, this factory owns the HTTP contract, and the host decides whether a key is present.
