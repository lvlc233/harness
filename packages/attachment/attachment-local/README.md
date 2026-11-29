---
description: "Local attachment provider: content-addressed images and files under <home>/attachments/<sha256>.<ext>, atomic temp-file writes, digest checks on read, deduplication by identical bytes, a total-size quota, and explicit GC."
kind: "package-reference"
---

# @new-harness/attachment-local

English | [中文](README.zh.md)

## Summary

`@new-harness/attachment-local` implements `ctx.attachments` on local disk. Every image or file becomes one file named `<sha256>.<ext>` under `<home>/attachments/`; identical bytes resolve to the same file, writes go through a temporary file plus `rename`, and `read()` re-hashes the bytes before returning them. The provider is isolated per harness home, so two profiles with different homes never share attachments. Restarting the process changes nothing: `has()` and `read()` work from the path alone. A total-size quota (`maxTotalBytes`, default 1 GiB) first runs a controlled GC when a write would exceed it — deleting only attachments that no session log references — and only when that still does not free enough does the write fail with `QUOTA_EXCEEDED`. `gc()` can also be called explicitly.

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
new LocalAttachmentService(ctx, { home, maxFileBytes: 5 * 1024 * 1024, maxTotalBytes: 200 * 1024 * 1024 })

const ref = await ctx.attachments.put({ mediaType: 'image/png', data })
const stored = await ctx.attachments.read(ref)

const file = await ctx.attachments.putFile({ mediaType: 'text/plain', data, name: 'notes.txt' })
const fileBytes = await ctx.attachments.readFile(file)

const result = await service.gc() // { removed, bytes }
```

`@new-harness/bundle-core` mounts this provider with the harness home on its `attachments` row, so a default harness already has `ctx.attachments`. The directory is created lazily on the first write; mounting the provider writes nothing.

The provider runs one controlled GC at startup by default (`gcOnStart: false` disables it); the first write waits for that pass so a just-written attachment is never mistaken for an orphan. The same GC also runs on quota pressure. The CLI exposes it explicitly:

```text
new-harness attachments gc [--profile <name>] [--home <dir>]
removed 2 attachment(s), 8192 bytes
```

## Understand the implementation

`AttachmentService.put()` / `putFile()` perform media-type, base64, emptiness, size, and sha256 validation; this package only implements the storage half:

- `store(ref, bytes)` / `storeFile(ref, bytes)` skip the write when `<sha256>.<ext>` already exists, otherwise reserve the bytes against the total-size quota, create `attachments/`, write a `.tmp` file with `flag: 'wx'` in the same directory, and rename it onto the final name. On Windows, where `rename` cannot overwrite an existing target, losing a race with another writer is treated as success and the temporary file is removed.
- The quota reservation first checks the cached total. If the write would exceed `maxTotalBytes`, it runs the same controlled GC as `gc()` (only unreferenced attachments are deleted, temporary files untouched), rescans, and retries the check. If the total is still too large — typically because every attachment is referenced by a session log — the write throws `QUOTA_EXCEEDED`; referenced bytes are never deleted to make room.
- `read(ref)` / `readFile(ref)` read the file, compute its sha256, and reject with `CORRUPT` when the digest differs from the reference. A missing file is `MISSING`, not an empty success.
- `has(ref)` maps an image reference to a path and stats it; an invalid reference (bad sha256 or unsupported media type) answers `false` instead of throwing.
- `totalBytes()` returns the cached total used for quota checks; the cache is filled by a directory scan on first use, incremented after each successful write, and invalidated by `gc()`.
- `gc()` scans `<home>/attachments/*` and `<home>/sessions/*.jsonl`: a file is kept when a 64-hex id string (the sha256, which is also the reference id) appears in any session log, and deleted otherwise. It only touches regular files whose name starts with a 64-hex digest; temporary files are left alone. It returns `{ removed, bytes }`.

The file name is derived from `ref.sha256` and `ref.mediaType` only: image types use the fixed `.png` / `.jpg` / `.webp` / `.gif` mapping, files use `fileExtension()` (for example `text/plain` → `.txt`). The display name never affects the path, so a reader can rebuild it from `mediaType` alone. That keeps the store content-addressed and idempotent, and it means a hand-edited log that names a valid-looking digest cannot escape `attachments/`.

Quota accounting is approximate under concurrency (two simultaneous writes can both pass the check before either lands), which is acceptable for a single-process local store. The automatic reclaim is deliberately conservative: it only deletes bytes no session log mentions, never referenced attachments and never temporary files, so a store whose referenced attachments alone exceed the quota keeps failing new writes instead of dropping history.

## Further Exploration

- [`@new-harness/attachment`](../attachment/README.md) — the seam, reference shapes, validation rules, and file extensions.
- [`@new-harness/bundle-core`](../../bundle/core/README.md) — the `attachments` row that mounts this provider.
- [`@new-harness/loop`](../../agent/loop/README.md) — resolves image references into inline bytes; maps file blocks to `[file <name>]` text.
- [`@new-harness/cli`](../../../apps/cli) — the `attachments gc` subcommand.

## Model Experience

### What the model sees

Only inline image bytes, after `buildRequest()` resolves the reference, and `[file <name>]` text for files. The local path never enters the prompt.

### Token effect

None from storage. The bytes' visual-token cost is the provider's accounting; files do not participate in the image budget.

### KV Cache effect

None. Files are immutable and content-addressed, but nothing in the cache path observes them.

## Known Limitations and Deferred Work

- **Local disk only.** No object storage, signed URLs, or shared storage between machines.
- **Reclaim is coarse and log-based.** Both `gc()` and the quota path keep any digest that appears anywhere in a session log, including replaced/hidden events and unrelated 64-hex strings; neither checks whether a live record actually still resolves the reference, and neither runs on a schedule. A quota write can therefore reclaim a just-written attachment whose message is not in a log yet — the log is the only liveness signal this provider has.
- **Quota is per provider instance and approximate.** It is computed from a directory scan and then cached; a second process writing into the same home is not reflected until a restart or GC.
- **No image decoding.** The extension comes from the declared media type, and the content is stored verbatim; a mislabeled image stays mislabeled.
- **No per-home sandbox.** The provider trusts `home` as given by the composition layer; it does not restrict it further.
- **Whole-file I/O.** `read()` loads the whole file and hashes it per call; there is no streaming or cache.
- **Concurrent writers rely on rename.** Two processes writing the same bytes both succeed, but the loser's temporary file is removed only after its own rename attempt; a crash between write and rename leaves a `.tmp` file behind.

## Dev Note

The provider carries no index and no lock file: the filename is the index. That keeps restart semantics trivial and makes deletion a plain file operation. GC re-derives liveness from the session logs instead of an index, which is why it is explicit and conservative: keeping a byte for too long is recoverable, deleting a referenced one is not.
