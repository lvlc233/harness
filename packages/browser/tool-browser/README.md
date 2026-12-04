---
description: "Browser tools for the model: browser_open returns a page title and truncated text, browser_screenshot saves a PNG."
kind: "package-reference"
---

# @new-harness/tool-browser

English | [中文](README.zh.md)

## Summary

`@new-harness/tool-browser` declares two tools over `ctx.browser`: `browser_open` (http(s) URL → title plus truncated visible text) and `browser_screenshot` (http(s) URL → saved PNG path). It launches nothing itself; the provider behind the seam does the work.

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
import { mountBrowserTools } from '@new-harness/tool-browser'

mountBrowserTools(ctx)                 // uses ctx.browser
mountBrowserTools(ctx, { maxChars: 2000, provider: 'local' })
```

The host must have mounted `@new-harness/browser` plus a provider (`@new-harness/browser-local`); mounting the tools without one throws `mountBrowserTools requires a browser provider`.

`browser_open` output is deterministic:

```text
<title or (no title)>
<finalUrl>

<visible text, cut at maxChars; a trailing "[truncated]" when cut>
```

An empty page prints `(no visible text)`. `browser_screenshot` returns `screenshot saved to <path> (<width>x<height>)`, or `screenshot saved to <path>` when the provider reports no size.

## Understand the implementation

Both tools validate the URL through `parseHttpUrl` before touching the browser service, so `file:`, `javascript:`, and garbage fail with `unsupported protocol` / `invalid URL` instead of reaching a process. `browser_open` asks `ctx.browser.fetchPage` for a `BrowserPage` and truncates `text` at `maxChars` (default 4000), appending `[truncated]` so the model knows the page continued. `browser_screenshot` resolves an optional `path` against the workspace root (`options.root` → `ctx.fs.root()` → process cwd) and rejects anything outside it with `"path" escapes the filesystem root` before the provider is called; without a path the provider writes its default file under its own temp root. The result reports the absolute path the provider wrote.

Errors from the seam propagate as tool error results: a provider without screenshot support yields `browser provider "<name>" does not support screenshots`; a missing browser yields the `BROWSER_NOT_FOUND` message; a timeout yields the `BROWSER_TIMEOUT` message. None of them abort the batch — the tools layer turns a throw into an `isError` result.

## Further Exploration

- [`@new-harness/browser`](../browser/README.md) — the `ctx.browser` contract.
- [`@new-harness/browser-local`](../browser-local/README.md) — the default provider.
- [`@new-harness/tool-web`](../../web/tool-web/README.md) — `fetch_url`, the no-browser alternative for plain HTTP.

## Model Experience

### What the model sees

`browser_open` gives title + final URL + text, not the DOM: script, style, and head content are already gone, and the text is capped. `browser_screenshot` gives only a path — the image is not inlined into the conversation.

### Token effect

Each `browser_open` costs at most `maxChars` characters (4000 by default) plus two header lines; without the cap a page could consume the whole context.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Read-only.** No clicking, typing, or following links; a follow-up turn is a new URL.
- **No image in the result.** `browser_screenshot` returns a path, so the model cannot see what it captured.
- **One page per call.** No session persistence across calls; cookies and logins do not carry over.
- **Text only from `<body>`.** Title and metadata are only reflected through the two header lines.
- **Truncation is silent beyond the marker.** The model knows text was cut, not by how much.

## Dev Note

The tools are the only place that decides how much page text a model may see; the provider cap is a memory guard, not a context budget. Keep the projection here so switching providers cannot change what the model sees.
