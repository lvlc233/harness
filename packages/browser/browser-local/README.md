---
description: "Local headless Edge/Chrome provider for ctx.browser: --dump-dom text, --screenshot PNG, no extra npm dependencies."
kind: "package-reference"
---

# @new-harness/browser-local

English | [中文](README.zh.md)

## Summary

`@new-harness/browser-local` implements `BrowserProvider` with the Edge/Chrome already installed on the machine. It shells out to `<exe> --headless=new --dump-dom` for text and `--screenshot` for PNGs, using a throwaway `--user-data-dir` and a hard timeout. No npm dependency is added: the browser is the dependency.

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
import { BrowserService } from '@new-harness/browser'
import { LocalBrowserProvider, findBrowserExecutable } from '@new-harness/browser-local'

await ctx.use(BrowserService)
ctx.browser.registerProvider(new LocalBrowserProvider({
  // optional: executablePath, env, platform, timeoutMs, waitMs, width, height
}))

const page = await ctx.browser.fetchPage('https://example.com/')
```

From the CLI: `new-harness browser open <url>` and `new-harness browser shot <url> [--out <file>]`.

Executable resolution order: `executablePath` option → `BROWSER_PATH` environment variable → well-known Edge/Chrome install paths for the current platform (Windows `msedge.exe` / `chrome.exe`, macOS `/Applications/...`, Linux `/usr/bin/...`). An explicitly configured path is used as-is: when it does not exist the provider throws `BROWSER_NOT_FOUND` naming that path instead of silently switching to another browser. Common install paths are filtered by existence; when none exists the error names all three ways to fix it. The CLI prints the message to stderr and exits 1 — it never waits for a browser that is not there.

Tests inject `run(executable, args, options)`, so no browser is needed:

```text
new LocalBrowserProvider({
  run: async (exe, args, options) => ({ code: 0, signal: null, stdout: '<html>…</html>', stderr: '', timedOut: false }),
})
```

## Understand the implementation

`fetchPage` validates http/https, resolves the executable, creates a temp `--user-data-dir`, and runs:

```text
<exe> --headless=new --disable-gpu --no-first-run --user-data-dir=<temp>
      --virtual-time-budget=<waitMs> --dump-dom <url>
```

`--dump-dom` prints the rendered DOM, so scripts have run before the output is captured. Text is taken from `<body>`, with `script`/`style`/`noscript`/`template`/`svg` and comments removed, block closes and `<br>` turned into newlines, entities decoded, whitespace collapsed, and the result cut at `maxTextChars` (default 200k). The `<title>` becomes `title`. Because `--dump-dom` cannot see HTTP redirects, `finalUrl` is the `<base href>` resolved against the request URL, or the request URL when there is no `<base>`.

`screenshot` runs the same prefix with `--window-size=<w>x<h>`, `--hide-scrollbars`, and `--screenshot=<path>`; the PNG path is the caller's `path` or `new-harness-browser-<ts>-<pid>.png` in the temp root, and the file is checked for existence before success is reported.

Timeouts: the runner kills the child at `timeoutMs` (default 30s, capped by the provider's own default) and sends `SIGKILL` two seconds later if it is still alive; the provider then throws `BROWSER_TIMEOUT`. The temp `--user-data-dir` is deleted in a `finally` block after every call, success or failure.

## Further Exploration

- [`@new-harness/browser`](../browser/README.md) — the service definition and error codes.
- [`@new-harness/tool-browser`](../tool-browser/README.md) — the tools that consume this provider.
- [`@new-harness/shell-local`](../../shell/shell-local/README.md) — another local provider that spawns processes.

## Model Experience

### What the model sees

Only through `browser_open` / `browser_screenshot`. It sees the page title, the final URL, and truncated visible text — not the DOM, not script sources, not response headers.

### Token effect

Bounded: the text is truncated at the provider cap and again at the tool cap (4000 chars by default) before it reaches the conversation.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Read-only.** No click, type, scroll, or form submission. The provider only opens URLs.
- **Requires a local browser.** Edge or Chrome must be installed; there is no bundled engine.
- **Waiting is virtual time.** `--virtual-time-budget` fast-forwards timers, so pages that depend on real network latency, long polling, or animations may be captured too early or too late.
- **No cookies, login, or anti-bot handling.** Each call starts from an empty profile; CAPTCHAs and bot checks will fail.
- **Screenshot resolution is fixed** by `width`/`height` (default 1280×800) with `--hide-scrollbars`; there is no full-page or device-scale option.
- **`finalUrl` is inferred.** Redirect chains are invisible to `--dump-dom`; only `<base href>` is used.
- **Kill and cleanup are best-effort.** Killing the direct child does not guarantee every renderer exits on Windows, and a locked temp directory is left for the OS to clean.
- **One page per process.** No reuse of a browser session between calls.
- **No JavaScript evaluation.** There is no way to run an expression in the page.

## Dev Note

The provider is intentionally a thin shell over the installed browser: the interesting work is argument construction, output tightening, and cleanup. The injected runner is the seam that keeps the tests fast, offline, and independent of which browser the machine happens to have.
