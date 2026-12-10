---
description: "Track files a harness has read so write_file can require a fresh read instead of blind overwrite."
kind: "package-reference"
---

# @new-harness/fs-observation

English | [中文](README.zh.md)

## Summary

`@new-harness/fs-observation` provides `ctx.fsObservation`, an in-memory record of file reads. `write_file` checks it before overwriting an existing file: an unread file is `unread`, a file whose mtime/size changed since the read is `stale`. New files need no prior read. It is a policy aid, not a permission boundary.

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
import { FsObservationPolicy } from '@new-harness/fs-observation'

new FsObservationPolicy(ctx) // provides ctx.fsObservation
```

`tool-fs` consumes it automatically when present.

## Understand the implementation

`recordRead(path, { mtimeMs, size })` stores the stamp. `checkWrite(path, current)` returns `ok` when the file does not exist, `unread` when there is no stamp, `stale` when mtime or size differs, and `ok` when it matches. `observed()` returns every path this session has recorded, in first-seen order — the whole set, unfiltered; it is the query `@new-harness/present` uses for its `files` state. `tool-fs` records on read and checks before write; after a successful write it re-records the new stamp. The policy never touches disk.

## Further Exploration

- [`@new-harness/tool-fs`](../tool-fs/README.md) — the consumer.
- [`@new-harness/fs`](../fs/README.md) — the provider seam.
- [`@new-harness/base`](../../bundle/base/README.md) — mounts the policy by default.

## Model Experience

### What the model sees

On a blocked write, a tool error asks it to read the file first (`read "..." before overwriting it`) or says the file changed since it was read. After a read, the write succeeds.

### Token effect

The error text is small; reading the file may add its content to context.

### KV Cache effect

None.

## Known Limitations

- **In-memory only.** Restarting the harness forgets what was read.
- **Only `write_file` consults it.** Shell commands can still overwrite blindly; their boundary is the shell tool's approval + sandbox gate, not this policy.
- **No content hash.** mtime+size can miss same-size same-mtime edits.
- **No directories or deletes.**
- **Not a sandbox or permission check.**

## Dev Note

The policy exists to stop the common failure of overwriting a file the model never read. It is deliberately a service so a host can replace or disable it without changing the tool.
