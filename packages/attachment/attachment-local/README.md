---
description: "Local image attachment provider: content-addressed files under <home>/attachments/<sha256>.<ext>, atomic temp-file writes, digest checks on read, and deduplication by identical bytes."
kind: "package-reference"
---

# @new-harness/attachment-local

English | [中文](README.zh.md)

## Summary

`@new-harness/attachment-local` implements `ctx.attachments` on local disk. Every image becomes one file named `<sha256>.<ext>` under `<home>/attachments/`; identical bytes resolve to the same file, writes go through a temporary file plus `rename`, and `read()` re-hashes the bytes before returning them. The provider is isolated per harness home, so two profiles with different homes never share attachments. Restarting the process changes nothing: `has()` and `read()` work from the path alone.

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
import { LocalAttachmentService } from '@new-harness/attachment-local'

new LocalAttachmentService(ctx, { home })          // <home>/attachments/
new LocalAttachmentService(ctx, { home, maxBytes: 2 * 1024 * 1024 })

const ref = await ctx.attachments.put({ mediaType: 'image/png', data })
const stored = await ctx.attachments.read(ref)
```

`@new-harness/bundle-core` mounts this provider with the harness home on its `attachments` row, so a default harness already has `ctx.attachments`. The directory is created lazily on the first write; mounting the provider writes nothing.

## Understand the implementation

`AttachmentService.put()` performs media-type, base64, emptiness, size, and sha256 validation; this package only implements the storage half:

- `store(ref, bytes)` skips the write when `<sha256>.<ext>` already exists, otherwise creates `attachments/`, writes a `.tmp` file with `flag: 'wx'` in the same directory, and renames it onto the final name. On Windows, where `rename` cannot overwrite an existing target, losing a race with another writer is treated as success and the temporary file is removed.
- `read(ref)` reads the file, computes its sha256, and rejects with `CORRUPT` when the digest differs from the reference. A missing file is `MISSING`, not an empty success.
- `has(ref)` maps the reference to a path and stats it; an invalid reference (bad sha256 or unsupported media type) answers `false` instead of throwing.

The file name is derived from `ref.sha256` and `ref.mediaType` only. That makes the store content-addressed and idempotent, and it means a hand-edited log that names a valid-looking digest cannot escape `attachments/`.

## Further Exploration

- [`@new-harness/attachment`](../attachment/README.md) — the seam, reference shape, and validation rules.
- [`@new-harness/bundle-core`](../../bundle/core/README.md) — the `attachments` row that mounts this provider.
- [`@new-harness/loop`](../../agent/loop/README.md) — resolves references into inline bytes for adapters.

## Model Experience

### What the model sees

Only inline bytes, after `buildRequest()` resolves the reference. The local path never enters the prompt.

### Token effect

None from storage. The bytes' visual-token cost is the provider's accounting.

### KV Cache effect

None. Files are immutable and content-addressed, but nothing in the cache path observes them.

## Known Limitations and Deferred Work

- **Local disk only.** No object storage, signed URLs, or shared storage between machines.
- **No cleanup or GC.** Files accumulate for the lifetime of the home; there is no reference counting or quota.
- **No image decoding.** The extension comes from the declared media type, and the content is stored verbatim; a mislabeled image stays mislabeled.
- **No per-home sandbox.** The provider trusts `home` as given by the composition layer; it does not restrict it further.
- **Whole-file I/O.** `read()` loads the whole image and hashes it per call; there is no streaming or cache.
- **Concurrent writers rely on rename.** Two processes writing the same bytes both succeed, but the loser's temporary file is removed only after its own rename attempt; a crash between write and rename leaves a `.tmp` file behind.

## Dev Note

The provider carries no index and no lock file: the filename is the index. That keeps restart semantics trivial and makes deletion a plain file operation, at the cost of leaving retention policy to a future slice.
