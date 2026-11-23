---
description: "Optional Bearer-token authentication for hosts: createTokenAuth, tokenFromUrl, env fallback, timing-safe compare."
kind: "package-reference"
---

# @new-harness/auth

English | [中文](README.zh.md)

## Summary

`@new-harness/auth` builds an optional Bearer-token checker. `createTokenAuth({ token?, env? })` reads the explicit token or `HARNESS_WEB_TOKEN`; if neither is set it returns `undefined`, and the host stays open. `tokenFromUrl(url)` extracts `?token=` for a page's first load.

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
import { createTokenAuth, tokenFromUrl } from '@new-harness/auth'

const auth = createTokenAuth() // HARNESS_WEB_TOKEN
if (auth !== undefined && !auth.check(request.headers.authorization)) {
  // 401
}
```

The web host enables it with `--token` or `HARNESS_WEB_TOKEN`.

## Understand the implementation

`createTokenAuth` trims the configured token and returns `undefined` for an empty value, which is how hosts express "auth disabled". `check` requires the `Bearer` scheme (case-insensitive), compares byte lengths first, then uses `crypto.timingSafeEqual`. A malformed header, a raw token without `Bearer`, or a different length fails. `tokenFromUrl` parses the query relative to a dummy origin and returns `undefined` on missing/empty values.

## Further Exploration

- [`apps/web`](../../../apps/web/README.md) — protected page and API routes.
- [`@new-harness/settings`](../../settings/settings/README.md) — settings deliberately do not store secrets.

## Model Experience

### What the model sees

Nothing; authentication happens before the agent is reached.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **One shared token.** No users, roles, sessions, or rotation.
- **Token in URL is visible.** `?token=` can leak through history, logs, or referrers.
- **No rate limiting.** Brute force is not slowed here.
- **No TLS.** The host binds loopback; exposing it needs a reverse proxy.
- **No cookie flow.** The browser page keeps the token in memory for fetch calls.

## Dev Note

Auth is a check, not a user system: enough to stop a local port from being open to the LAN, not an identity layer. The host decides which routes call it.
