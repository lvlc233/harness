---
description: "Filesystem service definition (ctx.fs): read, write, list, stat behind a replaceable provider."
kind: "package-reference"
---

# @new-harness/fs

English | [中文](README.zh.md)

## Summary

`@new-harness/fs` declares the `ctx.fs` service: `read`, `write`, `list`, and `stat` over absolute paths. It contains no I/O. Providers decide the root, confinement, read-only behavior, or whether storage is remote or in-memory; tools depend only on this interface.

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
import { FsService } from '@new-harness/fs'

class MemoryFs extends FsService {
  async read(path, maxBytes) { /* ... */ }
  async write(path, data) { /* ... */ }
  async list(path) { /* ... */ }
  async stat(path) { /* ... */ }
}
```

Hosts normally mount a provider (`@new-harness/fs-local`) and then the tools.

## Understand the implementation

`FsService` is an abstract Cordis `Service` registered as `fs`. `read` takes a byte limit so providers can reject large files before allocating; `write` receives bytes and owns parent-directory creation; `list` returns sorted `{ name, directory }` entries; `stat` reports file/directory/size. Path confinement is a provider responsibility, not this package's.

## Further Exploration

- [`@new-harness/fs-local`](../fs-local/README.md) — the local disk provider.
- [`@new-harness/tool-fs`](../tool-fs/README.md) — the consumer (read_file/write_file/list_dir).
- [`@new-harness/base`](../../bundle/base/README.md) — mounts the local provider.

## Model Experience

### What the model sees

Nothing directly; it sees the tools. Swapping the provider changes where those tools read and write, not their schemas.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Four methods only.** No copy, move, delete, watch, or glob.
- **Absolute paths.** Consumers resolve before calling; no root-relative API.
- **No capability negotiation.** A provider cannot declare which methods it supports.
- **No event stream.** No change notifications.
- **Search is not migrated yet.** `tool-search` still uses `node:fs` directly.

## Dev Note

This package exists so `tool-fs` can be tested against an in-memory provider and later against a remote one. The interface is intentionally small: only what the current tools need.
