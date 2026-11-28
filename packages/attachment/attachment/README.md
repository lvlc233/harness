---
description: "Save uploaded files under <cwd>/attachments with sanitized names, numeric suffixes for duplicates, and a 10 MiB default cap."
kind: "package-reference"
---

# @new-harness/attachment

English | [中文](README.zh.md)

## Summary

`@new-harness/attachment` saves raw uploaded bytes to `<cwd>/attachments/` and returns a relative POSIX path. Names are reduced to a safe basename, duplicates get `-1`, `-2`, suffixes, and the default size cap is 10 MiB. Multipart parsing is not included; callers pass bytes.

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
import { listAttachments, saveAttachment } from '@new-harness/attachment'

const saved = await saveAttachment(cwd, 'note.txt', bytes)
// { path: 'attachments/note.txt', bytes: 5 }
await listAttachments(cwd)
```

The web host exposes `POST /api/attach?name=<file>` for raw bodies.

## Understand the implementation

`sanitizeName` takes the basename (handling both separators), replaces unsafe characters with `_`, strips leading dots, rejects empty or dot-only names, and caps length at 120. `uniqueName` probes the directory and appends a numeric suffix before the extension. `saveAttachment` checks size, creates `attachments/`, writes the bytes, and returns the relative path. `listAttachments` returns sorted file names or an empty array when the directory is absent.

## Further Exploration

- [`@new-harness/cli`](../../../apps/cli/README.md) — no uploads yet; files are read by tools.
- [`apps/web`](../../../apps/web/README.md) — the upload endpoint and Attach button.

## Model Experience

### What the model sees

Only the path the host puts into the prompt (`[attached: attachments/note.txt]`); the bytes stay outside the context.

### Token effect

An attachment adds a path line, not file content.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Raw bytes only.** No multipart/form-data parsing.
- **No content inspection.** Extension and MIME are not verified.
- **No cleanup.** Attachments accumulate in the working directory.
- **Local disk only.** No object storage or signed URLs.
- **Name collisions by design.** `a.txt` and `a-1.txt` can both exist; that is intentional.

## Dev Note

The package is a small storage policy, separated from the HTTP layer so the CLI or SDK can attach files later with the same naming rules.
