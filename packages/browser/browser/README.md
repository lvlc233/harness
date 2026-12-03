---
description: "Browser service definition (ctx.browser): open an http(s) page as text and take a screenshot behind a replaceable provider."
kind: "package-reference"
---

# @new-harness/browser

English | [中文](README.zh.md)

## Summary

`@new-harness/browser` declares the `ctx.browser` service: `registerProvider`, `fetchPage`, and `screenshot`. It contains no process launch and no HTML parsing. Providers decide whether pages are opened by a local headless Edge/Chrome, a remote browser service, or a test double; tools depend only on this interface.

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
import { BrowserService, BrowserError, parseHttpUrl } from '@new-harness/browser'
import { LocalBrowserProvider } from '@new-harness/browser-local'

await ctx.use(BrowserService)
ctx.browser.registerProvider(new LocalBrowserProvider({}))

const page = await ctx.browser.fetchPage('https://example.com/')
const shot = await ctx.browser.screenshot('https://example.com/', { path: 'example.png' })
```

A provider is a plain object: `{ name, fetchPage, screenshot? }`. Hosts register one provider and mount the tools (`@new-harness/tool-browser`), or call the service directly (`new-harness browser open`).

Errors are `BrowserError` with a stable `code`: `BROWSER_INVALID_URL`, `BROWSER_NO_PROVIDER`, `BROWSER_UNSUPPORTED`, `BROWSER_NOT_FOUND`, `BROWSER_TIMEOUT`, `BROWSER_FAILED`. Branch on the code; the message is for humans.

## Understand the implementation

`BrowserService` is a Cordis `Service` registered as `browser` that holds a provider registry. `registerProvider` rejects empty and duplicate names and returns an idempotent disposer. `fetchPage` and `screenshot` validate the URL with `parseHttpUrl` (http/https only) before selecting a provider, then route to the named provider or the first registered one. `screenshot` on a provider without the optional `screenshot` method fails with `BROWSER_UNSUPPORTED` instead of silently degrading.

`BrowserPage.finalUrl` is "what the provider could observe as the final URL", not a guarantee: see the local provider's `<base href>` rule. Consumers should treat it as a hint, and the requested `url` as the identity.

## Further Exploration

- [`@new-harness/browser-local`](../browser-local/README.md) — the local headless Edge/Chrome provider.
- [`@new-harness/tool-browser`](../tool-browser/README.md) — the consumer (`browser_open` / `browser_screenshot`).
- [`@new-harness/fs`](../../fs/fs/README.md) — the same seam/provider/tool shape for files.

## Model Experience

### What the model sees

Nothing directly; it sees `browser_open` and `browser_screenshot` from `@new-harness/tool-browser`. Swapping the provider changes how pages are opened, not the tool schemas.

### Token effect

None at this layer. The tool layer truncates the page text before it enters the conversation.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Read-only.** No click, type, scroll, evaluate, or form submission — not in this interface, so no provider can silently add them.
- **Two operations only.** A page as text, or a screenshot. No PDF, no DOM query, no network capture.
- **No provider negotiation.** A provider either has `screenshot` or it does not; there is no capability query for finer-grained features.
- **No events.** No navigation/redirect stream, so `finalUrl` is best-effort.

## Dev Note

The seam exists so the tools and the CLI can be tested without a browser, and so a server-side browser provider can replace the local one later without touching either. The interface is deliberately small: only what `browser_open` and `browser_screenshot` need.
