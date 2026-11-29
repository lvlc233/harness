---
description: "Attachment seam: content-addressed image and file references, standard-base64 admission, media-type and size validation, and the ctx.attachments service definition."
kind: "package-reference"
---

# @new-harness/attachment

English | [中文](README.zh.md)

## Summary

`@new-harness/attachment` defines the attachment seam: an `ImageAttachmentRef` or a `FileAttachmentRef` (small JSON objects with an id, media type, byte count, sha256, and — for files — a required display name) plus the abstract `AttachmentService` registered as `ctx.attachments`. `put()` validates a base64 image and `putFile()` validates a base64 non-image file; both hash the bytes and hand them to the provider's storage. `read()` / `readFile()` return the bytes, and `has()` answers whether an image reference still resolves. The package itself never touches a filesystem, a network, or a credential. Its job is that messages and record logs can carry a reference instead of base64, while adapters still receive inline image bytes from the request-assembly layer.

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

Mount a provider (for example `@new-harness/attachment-local`), then call the service through `ctx.attachments`:

```text
import { AttachmentService, AttachmentError } from '@new-harness/attachment'
import type { FileAttachmentRef, ImageAttachmentRef } from '@new-harness/attachment'

const ref: ImageAttachmentRef = await ctx.attachments.put({
  mediaType: 'image/png',
  data: 'iVBORw0KGgo=', // standard base64, no data: prefix
  name: 'cat.png',
})

await ctx.attachments.has(ref) // true while the provider still holds the bytes
const stored = await ctx.attachments.read(ref) // { mediaType, data }

// Non-image files use the same content-addressed store, no image whitelist.
const file: FileAttachmentRef = await ctx.attachments.putFile({
  mediaType: 'text/plain',
  data: 'aGVsbG8=',
  name: 'notes.txt',
})
const fileBytes = await ctx.attachments.readFile(file) // { mediaType, data }
```

A provider implements five storage methods:

```text
class MyAttachments extends AttachmentService {
  protected async store(ref: ImageAttachmentRef, bytes: Uint8Array): Promise<void> { /* ... */ }
  async read(ref: ImageAttachmentRef): Promise<StoredImage> { /* ... */ }
  async has(ref: ImageAttachmentRef): Promise<boolean> { /* ... */ }
  protected async storeFile(ref: FileAttachmentRef, bytes: Uint8Array): Promise<void> { /* ... */ }
  async readFile(ref: FileAttachmentRef): Promise<StoredFile> { /* ... */ }
}
// new MyAttachments(ctx) registers ctx.attachments
```

`put()` throws `AttachmentError` with a stable `code`: `UNSUPPORTED_MEDIA_TYPE`, `INVALID_BASE64`, `EMPTY_IMAGE`, or `TOO_LARGE`. `putFile()` adds `EMPTY_FILE` and `INVALID_FILE`, and uses `UNSUPPORTED_MEDIA_TYPE` when the media type is not shaped like `type/subtype`; it rejects empty bytes and anything over its `maxFileBytes` (default 25 MiB). Providers may throw `QUOTA_EXCEEDED` from their own storage when a total-size quota would be exceeded. A reference whose `sha256` is not 64 lowercase hex characters is rejected by `refSha256()` before any path is built.

`put()` also reads the pixel dimensions from the file header and records them as optional `width`/`height` on the reference. `estimateImageTokens(ref)` turns those dimensions into a request-budget estimate: `ceil(width / 512) * ceil(height / 512) * 85` tokens (one 512×512 tile is 85 tokens, the OpenAI low-detail order of magnitude). It returns `undefined` when the reference has no usable dimensions, so callers fall back to byte accounting.

`estimateImageTokensFor(providerId, ref, options?)` applies a provider-aware estimate on top of the same dimensions:

| `providerId` | Estimate |
|---|---|
| `openai`, `deepseek` | low detail: fixed 85; high detail: `85 + 170 × ceil(w/512) × ceil(h/512)` (the default, matching the endpoint's high/auto behaviour) |
| `anthropic` | `ceil(w × h / 750)` |
| anything else | the generic 512×512 tiles × 85 fallback |

```text
const ref = await ctx.attachments.put({ mediaType: 'image/png', data })
ref.width   // 640 when the header parsed, undefined otherwise
ref.height  // 480
estimateImageTokens(ref)                     // generic: 2 tiles wide × 1 tall = 170
estimateImageTokensFor('openai', ref)        // 85 + 170 × 2 = 425 at high detail
estimateImageTokensFor('anthropic', ref)     // ceil(640 × 480 / 750) = 410
```

These are **local budgeting heuristics, not provider billing**: the provider's reported `usage` stays authoritative. The numbers only decide what `@new-harness/loop` keeps inside `imageTokenBudget`, and `estimateImageTokensFor` returns `undefined` for a reference without usable dimensions, so the loop falls back to `imageBytesBudget`.

## Understand the implementation

`AttachmentService` owns validation, hashing, and the reference shape; the provider only persists and reads bytes. For images the accepted media types are `image/png`, `image/jpeg`, `image/webp`, and `image/gif`; the default cap is 10 MiB and a provider may pass a smaller `maxBytes` to the constructor. For files the media type only needs to match `type/subtype` (case is normalized to lowercase); the default cap is 25 MiB, overridable through `maxFileBytes`. Both entry points decode standard base64 (length multiple of four, padding only at the end), reject empty input, hash the decoded bytes with sha256, and set `id` equal to that digest. The check happens before storage, so a rejected attachment writes nothing.

Dimensions come from `imageDimensions(bytes)`, which reads only the header — PNG `IHDR`, the GIF logical screen, WebP `VP8X`/`VP8`/`VP8L`, and the first JPEG `SOFn` segment. A header that is truncated, unknown, or carries non-positive dimensions yields no `width`/`height`; that never fails the write, and the rest of the pipeline treats the image as "size unknown". No pixels are decoded, so a corrupt image with a valid header is accepted exactly as before.

The reference is deliberately path-free and URL-free: `id` is an opaque content address, and every reader must go through `read()` / `readFile()` (or a provider-specific path resolver). `imageExtension()` maps an image media type to `.png` / `.jpg` / `.webp` / `.gif`; `fileExtension()` maps a file media type to a stable extension — a fixed table for common types (`text/plain` → `.txt`, `application/pdf` → `.pdf`) and a normalized subtype for the rest. Providers use these to choose a file name, so the same reference always resolves to the same path.

## Further Exploration

- [`@new-harness/attachment-local`](../attachment-local/README.md) — the local provider: `<home>/attachments/<sha256>.<ext>`, atomic writes, digest-verified reads, a total-size quota, and explicit GC.
- [`@new-harness/llm`](../../core/llm/README.md) — `ImageBlock` carries either an attachment reference or inline bytes; `FileBlock` carries a file reference only.
- [`@new-harness/record`](../../core/record/README.md) — `appendUserMessage()` normalizes inline images into references and validates file references.
- [`@new-harness/loop`](../../agent/loop/README.md) — `buildRequest()` resolves image references into inline bytes and maps file blocks to `[file <name>]` text.

## Model Experience

### What the model sees

The model never sees an image reference: the loop resolves attachment references into inline base64 before the adapter maps the request (or into a text placeholder when the request's image budget is exceeded). File references never become bytes in a prompt: both the loop and the adapters map them to `[file <name|id>]`. What the log stores is only the reference.

### Token effect

References add no prompt text of their own; their JSON is metadata. Image bytes reach the provider only in the request, and the provider's reported `usage` is authoritative for billing. `estimateImageTokens()` / `estimateImageTokensFor()` are only the loop's local, provider-aware budgeting heuristics — generic 512×512 tiles × 85, OpenAI-compatible low/high, Anthropic pixels / 750 — not a bill. Files are not counted by the image budget at all.

### KV Cache effect

None. The service holds no prompt state.

## Known Limitations and Deferred Work

- **Raster images plus opaque files.** Audio/video have no special handling: they upload as files and reach the model as a text placeholder, never as native media. The media type is declared by the caller, not sniffed from the bytes.
- **Header-only size parsing.** `put()` reads the PNG/GIF/WebP/JPEG header for `width`/`height` and stores them on the reference; it still does not decode pixels, so a broken image with a valid header is accepted, and images without a readable header carry no dimensions.
- **No offload budget in the seam.** The per-request image budgets (token-first, byte fallback) and their `[image omitted: …]` placeholders are `@new-harness/loop`'s job; this package only stores and reads bytes, so it neither counts nor drops images.
- **No retention policy in the seam.** Content-addressed bytes stay until the provider deletes them; the seam itself has no listing, GC, or reference counting. `@new-harness/attachment-local` implements `gc()` plus a total-size quota, but does not run them automatically.
- **Whole-input decoding.** `put()` / `putFile()` read the complete base64 string and decoded buffer into memory; they do not stream.
- **No UI upload here.** Upload routes live in `@new-harness/host-api`; this package only defines the storage contract.

## Dev Note

The seam exists so `llm`, `record`, and `loop` can agree on one serializable attachment shape without depending on a storage backend. `id = sha256` is a deliberate simplification: it makes deduplication and corruption checks free, and a later provider can add a separate opaque id without changing the log shape. Files reuse that shape with a required `name` instead of `width`/`height`, because the one thing a model and a download both need is a stable label.
