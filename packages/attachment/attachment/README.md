---
description: "Image attachment seam: content-addressed references, standard-base64 admission, media-type and size validation, and the ctx.attachments service definition."
kind: "package-reference"
---

# @new-harness/attachment

English | [中文](README.zh.md)

## Summary

`@new-harness/attachment` defines the image-attachment seam: an `ImageAttachmentRef` (a small JSON object with an id, media type, byte count, sha256, and optional display name) plus the abstract `AttachmentService` registered as `ctx.attachments`. `put()` validates a base64 image, hashes it, and hands the bytes to the provider's storage; `read()` returns the bytes; `has()` answers whether a reference still resolves. The package itself never touches a filesystem, a network, or a credential. Its job is that messages and record logs can carry a reference instead of base64, while adapters still receive inline bytes from the request-assembly layer.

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
import type { ImageAttachmentRef } from '@new-harness/attachment'

const ref: ImageAttachmentRef = await ctx.attachments.put({
  mediaType: 'image/png',
  data: 'iVBORw0KGgo=', // standard base64, no data: prefix
  name: 'cat.png',
})

await ctx.attachments.has(ref) // true while the provider still holds the bytes
const stored = await ctx.attachments.read(ref) // { mediaType, data }
```

A provider implements three storage methods:

```text
class MyAttachments extends AttachmentService {
  protected async store(ref: ImageAttachmentRef, bytes: Uint8Array): Promise<void> { /* ... */ }
  async read(ref: ImageAttachmentRef): Promise<StoredImage> { /* ... */ }
  async has(ref: ImageAttachmentRef): Promise<boolean> { /* ... */ }
}
// new MyAttachments(ctx) registers ctx.attachments
```

`put()` throws `AttachmentError` with a stable `code`: `UNSUPPORTED_MEDIA_TYPE`, `INVALID_BASE64`, `EMPTY_IMAGE`, or `TOO_LARGE`. A reference whose `sha256` is not 64 lowercase hex characters is rejected by `refSha256()` before any path is built.

`put()` also reads the pixel dimensions from the file header and records them as optional `width`/`height` on the reference. `estimateImageTokens(ref)` turns those dimensions into a request-budget estimate: `ceil(width / 512) * ceil(height / 512) * 85` tokens (one 512×512 tile is 85 tokens, the OpenAI low-detail order of magnitude). It returns `undefined` when the reference has no usable dimensions, so callers fall back to byte accounting.

```text
const ref = await ctx.attachments.put({ mediaType: 'image/png', data })
ref.width   // 640 when the header parsed, undefined otherwise
ref.height  // 480
estimateImageTokens(ref) // 2 tiles wide × 1 tall = 170
```

## Understand the implementation

`AttachmentService` owns validation, hashing, and the reference shape; the provider only persists and reads bytes. The accepted media types are `image/png`, `image/jpeg`, `image/webp`, and `image/gif`; the default cap is 10 MiB and a provider may pass a smaller `maxBytes` to the constructor. `put()` decodes standard base64 (length multiple of four, padding only at the end), rejects empty input, hashes the decoded bytes with sha256, and sets `id` equal to that digest. The check happens before storage, so a rejected image writes nothing.

Dimensions come from `imageDimensions(bytes)`, which reads only the header — PNG `IHDR`, the GIF logical screen, WebP `VP8X`/`VP8`/`VP8L`, and the first JPEG `SOFn` segment. A header that is truncated, unknown, or carries non-positive dimensions yields no `width`/`height`; that never fails the write, and the rest of the pipeline treats the image as "size unknown". No pixels are decoded, so a corrupt image with a valid header is accepted exactly as before.

The reference is deliberately path-free and URL-free: `id` is an opaque content address, and every reader must go through `read()` (or a provider-specific path resolver in a future slice). `imageExtension()` maps a media type to `.png` / `.jpg` / `.webp` / `.gif`; providers use it to choose a file name.

## Further Exploration

- [`@new-harness/attachment-local`](../attachment-local/README.md) — the local provider: `<home>/attachments/<sha256>.<ext>`, atomic writes, digest-verified reads.
- [`@new-harness/llm`](../../core/llm/README.md) — `ImageBlock` carries either an attachment reference or inline bytes.
- [`@new-harness/record`](../../core/record/README.md) — `appendUserMessage()` normalizes inline images into references.
- [`@new-harness/loop`](../../agent/loop/README.md) — `buildRequest()` resolves references into inline bytes for adapters.

## Model Experience

### What the model sees

The model never sees a reference: the loop resolves attachment references into inline base64 before the adapter maps the request (or into a text placeholder when the request's image budget is exceeded). What the log stores is only the reference.

### Token effect

References add no prompt text of their own; their JSON is metadata. Image bytes reach the provider only in the request, and the provider's reported `usage` is authoritative for billing. `estimateImageTokens()` is only the loop's local budgeting heuristic — 85 tokens per 512×512 tile — not a bill.

### KV Cache effect

None. The service holds no prompt state.

## Known Limitations and Deferred Work

- **Raster images only.** No files, audio, or video; the media type is declared by the caller, not sniffed from the bytes.
- **Header-only size parsing.** `put()` reads the PNG/GIF/WebP/JPEG header for `width`/`height` and stores them on the reference; it still does not decode pixels, so a broken image with a valid header is accepted, and images without a readable header carry no dimensions.
- **No offload budget in the seam.** The per-request image budgets (token-first, byte fallback) and their `[image omitted: …]` placeholders are `@new-harness/loop`'s job; this package only stores and reads bytes, so it neither counts nor drops images.
- **No retention policy.** Content-addressed bytes stay until something outside this package deletes them; the seam has no listing, GC, or reference counting.
- **Whole-input decoding.** `put()` reads the complete base64 string and decoded buffer into memory; it does not stream.
- **No UI upload.** Nothing in this slice accepts a browser upload; `POST /api/attach` remains the host's separate legacy file upload.

## Dev Note

The seam exists so `llm`, `record`, and `loop` can agree on one serializable image shape without depending on a storage backend. `id = sha256` is a deliberate simplification: it makes deduplication and corruption checks free, and a later provider can add a separate opaque id without changing the log shape.
