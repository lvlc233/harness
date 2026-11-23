---
description: "SearXNG-backed WebSearch: GET /search?format=json, map title/url/content, configured by SEARXNG_URL."
kind: "package-reference"
---

# @new-harness/search-searxng

English | [中文](README.zh.md)

## Summary

`@new-harness/search-searxng` returns a `WebSearch` function for `@new-harness/tool-web` backed by a SearXNG instance's JSON API. The base URL comes from `SEARXNG_URL` or the options; results map `title`/`url`/`content` (or `snippet`) to the harness search shape and are cut to the requested limit.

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
import { createSearxngSearch } from '@new-harness/search-searxng'

const harness = await createHarness({ search: createSearxngSearch() }) // SEARXNG_URL
```

CLI and web attach it when `SEARXNG_URL` is set and `TAVILY_API_KEY` is not.

## Understand the implementation

The request is `GET <base>/search?q=<encoded>&format=json` with an accept header and a 20 s timeout. Non-2xx responses throw with the status and a short body. The mapper prefers `content` over `snippet`, defaults missing titles to `(untitled)`, and slices to `limit`. The URL is validated lazily so a host can test whether search is configured.

## Further Exploration

- [`@new-harness/tool-web`](../tool-web/README.md) — the `web_search` tool.
- [`@new-harness/search-tavily`](../search-tavily/README.md) — the other bundled provider.

## Model Experience

### What the model sees

Title/URL/snippet blocks through `web_search`; the backend is invisible.

### Token effect

Bounded by the tool's limit (max 10); snippets are returned as-is.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Instance must allow JSON.** Many public instances disable the format.
- **No auth.** No API key or basic-auth support.
- **No categories, language, or time range.** Query only.
- **No retry or caching.**
- **Trusts the instance.** Results are whatever it returns.

## Dev Note

This is the self-hosted alternative to Tavily: same `WebSearch` seam, no vendor key, but the user must run or trust an instance.
