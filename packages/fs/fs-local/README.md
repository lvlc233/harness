---
description: "Local filesystem provider for ctx.fs: rooted at a directory, with an optional read-only mode."
kind: "package-reference"
---

# @new-harness/fs-local

English | [中文](README.zh.md)

## Summary

`@new-harness/fs-local` implements `ctx.fs`: `LocalFsProvider` fixes a root directory, resolves every path inside it, and rejects writes when `readOnly: true`. It is the local provider behind `@new-harness/fs`.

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
import { LocalFsProvider } from '@new-harness/fs-local'

new LocalFsProvider(ctx, { root: process.cwd() })
// or new LocalFsProvider(ctx, { root: cwd, readOnly: true })
```

## Understand the implementation

The constructor resolves the root. `read` stats first, requires a regular file within the byte limit; `write` throws immediately in read-only mode, otherwise creates parent directories and writes bytes; `list` reads and sorts entries; `stat` returns file/directory/size. A path outside the root throws `escapes the filesystem root`.

## Further Exploration

- [`@new-harness/fs`](../fs/README.md) — the service definition.
- [`@new-harness/tool-fs`](../tool-fs/README.md) — the consumer.
- [`@new-harness/base`](../../bundle/base/README.md) — the default provider.

## Model Experience

### What the model sees

Nothing directly; tool behavior follows the provider.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Symlinks can escape the root.** Only a resolved-prefix check, no `realpath`.
- **No delete/move/copy.**
- **No quotas or sandbox.** `readOnly` blocks writes only.
- **No watcher.**
- **Local disk only.** Remote storage needs another provider.

## Dev Note

The local provider is both the default and the control for the seam: replacing it with an in-memory or restricted implementation requires no tool changes.
