---
description: "Atomic JSON storage: read, write via temp+rename, and a small typed JsonStore with fallback and update."
kind: "package-reference"
---

# @new-harness/storage

English | [中文](README.zh.md)

## Summary

`@new-harness/storage` provides `readJson(path)`, `writeJson(path, value)`, and `JsonStore`. Writes go to a temporary file and are renamed into place, so readers see either the old file or the complete new one. Invalid JSON is an error, not silently empty data.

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
import { JsonStore, readJson, writeJson } from '@new-harness/storage'

await writeJson(path, { count: 1 })
const value = await readJson(path)          // undefined when missing

const store = new JsonStore(path, { count: 0 })
await store.update((current) => ({ count: current.count + 1 }))
```

## Understand the implementation

`readJson` returns `undefined` on `ENOENT` and throws a path-bearing error on parse failure. `writeJson` creates the parent directory, writes pretty JSON to a random temp file, then renames it over the target; on Windows, if the rename reports `EEXIST`/`EPERM`, it unlinks the target and retries. `JsonStore` adds a fallback value and an `update()` read-modify-write helper.

## Further Exploration

- [`@new-harness/settings`](../../settings/settings/README.md) — uses this package for `settings.json`.
- [`@new-harness/session-persistence-jsonl`](../../session/persistence-jsonl/README.md) — append-only session logs, a different durability model.

## Model Experience

### What the model sees

Nothing; storage is host infrastructure.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Single writer assumed.** Temp+rename is atomic, but concurrent writers can lose updates.
- **No locking.** No file locks or compare-and-swap.
- **Whole-file writes.** Large objects are rewritten entirely.
- **No schema validation.** Callers validate types.
- **Windows fallback is not atomic.** The unlink+rename path has a small gap.

## Dev Note

The package exists so settings and future stores share one durability rule instead of each reimplementing temp files. JSONL sessions stay append-only, which is a different problem.
