---
description: "Atomic file replacement and a cross-process write lock: same-directory temp + rename, symlink safety, bounded Windows retries, dead-PID lock takeover."
kind: "package-library"
---

# @new-harness/atomic-write

English | [中文](README.zh.md)

## Summary

`@new-harness/atomic-write` ships two filesystem primitives: `writeFileAtomic()` replaces a file by writing a same-directory random temp file and renaming it into place (readers observe either the old content or the complete new content, and a pre-planted symlink on the temp path is never followed), and `withFileLock()` serializes read-modify-write loops across processes (`<path>.lock` records the holder PID, contenders back off exponentially, timeout fails explicitly, and only locks whose PID has exited are taken over). It does not `fsync`: it guarantees atomic visibility, not crash durability.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations](#known-limitations)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

```text
import { withFileLock, writeFileAtomic } from '@new-harness/atomic-write'

await writeFileAtomic('/home/u/.harness/sessions/s.meta.json', text, { permissions: 0o644 })

await withFileLock('/home/u/.harness/plugins.json', { waitMs: 2_000 }, async () => {
  const previous = await readCurrent()
  await writeFileAtomic('/home/u/.harness/plugins.json', render(previous), { permissions: 0o644 })
})
```

- `writeFileAtomic(path, data, { permissions })`: `data` accepts a string or `Uint8Array` (including Buffer); `permissions` is required (0–0o777) so the permission decision is visible at every call site; missing parent directories are created.
- `withFileLock(path, { waitMs? }, fn)`: the lock file is `<path>.lock` with `<pid>\n`; `waitMs` defaults to 2000; the parent directory must already exist (otherwise it fails before running `fn`); throwing inside `fn` still releases the lock the caller holds.

## Understand the implementation

### Write path

`writeFileAtomic` first creates a same-directory random-suffix temp file with `open(temp, 'wx', permissions)`: `wx` prevents following a symlink pre-planted at a predictable temp path, and the sibling location keeps the rename on one filesystem. It writes the payload and calls `rename(temp, path)`; on POSIX this replaces a symlink at the destination itself instead of writing through it. Windows `EACCES`/`EBUSY`/`EPERM` rename interruptions are retried up to 12 times with exponential backoff starting at 10ms and capped at 100ms per attempt (about 1s total), reusing the same complete temp file; a final failure removes the temp file in `finally` and leaves the target untouched.

### Lock path

`withFileLock` atomically creates the lock with `open(lockPath, 'wx', 0o600)` and writes the current PID. Contention (`EEXIST`, or `EPERM` on Windows when the lock file exists) backs off exponentially (capped at 250ms) until `waitMs`, then throws `file lock timeout ... (held by pid N)`.

There is exactly one takeover: when the record has a valid shape and `process.kill(pid, 0)` reports `ESRCH`, the contender re-reads the lock, verifies the record did not change, probes the PID once more, then `unlink`s the lock and retries immediately. Empty/corrupt records, the contender's own PID, a live PID, or `EPERM` (exists but not probeable) only wait and never delete. Release re-reads the lock and removes it only when it still holds our PID, so a successor's lock is never deleted. A failed `unlink` in either release or takeover throws (`stale file lock removal failed` names a gone holder PID on the takeover path): a lock left on disk while its holder is alive is treated as live by every later contender until the timeout, so swallowing that failure locks the directory for good. When `fn` throws and release also fails, the two reasons surface together as an `AggregateError`.

## Further Exploration

- [`@new-harness/session-persistence-jsonl`](../../session/persistence-jsonl/README.md) — atomic replacement and locking for session-header `updateMeta`.
- [`@new-harness/plugin`](../../plugin/plugin/README.md) — the read-modify-write of `plugins.json`'s disabled list.

## Model Experience

### What the model sees

Nothing: this is a host filesystem primitive with no tools and no request content.

### Token effect

None.

### KV Cache effect

None.

## Known Limitations

- **No crash durability.** Neither the file nor its parent directory is `fsync`ed, so a crash may roll back the rename. Atomicity covers visible content, not power-loss persistence.
- **Callers provide the complete content.** No streaming; the whole payload must fit in memory.
- **The lock only coordinates writers.** Readers never take it; a writer that bypasses `withFileLock` can still overwrite.
- **Corrupt lock records need an operator.** Empty/corrupt records or a PID reused by a live process are never taken over, so later writers time out; remove the lock by hand after confirming no holder remains.
- **Single host, single PID namespace.** Across a network filesystem, `process.kill(pid, 0)` probes the contender's host and may misclassify a live holder as exited.
- **Takeover has a race window.** Two contenders may both decide the holder is gone; both unlink and attempt `wx`, only one succeeds and the other keeps waiting, so they never enter the critical section together, at the cost of one extra backoff.
- **A symlink at the target itself is not rejected.** rename replaces the link rather than writing through it; callers that require "target must not be a link" should `lstat` first.

## Dev Note

Atomic replacement owns the swap; the write lock owns cross-process ordering. The seam is applied to session-header `updateMeta` and the `plugins.json` disabled list because both are read-merge-write loops: atomic writes alone would still let two processes overwrite each other's stale snapshot. The Windows retry wraps only the rename and never rewrites the temp file, avoiding a half-written state.
