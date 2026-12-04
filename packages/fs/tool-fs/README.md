---
description: "File tools for the agent: read_file, write_file, and list_dir, all confined to one working directory with a size limit."
kind: "package-reference"
---

# @new-harness/tool-fs

English | [中文](README.zh.md)

## Summary

`@new-harness/tool-fs` registers three tools through `mountFsTools(ctx, { cwd })`: `read_file`, `write_file`, and `list_dir`. Every relative path is resolved against the given working directory; absolute paths and `..` that escape it are rejected. Reads are capped at 1 MiB by default, writes create parent directories, and tool failures come back as `isError` results through the tools registry.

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
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { mountFsTools } from '@new-harness/tool-fs'

const ctx = new Context()
await ctx.use(ToolRegistry)
const dispose = mountFsTools(ctx, { cwd: process.cwd(), maxFileBytes: 1024 * 1024 })
```

Model-facing tools:

- `read_file { path }` — UTF-8 text under the working directory;
- `write_file { path, content }` — full content, parent directories created;
- `list_dir { path? }` — names, directories suffixed with `/`, default `.`.

## Understand the implementation

`inside()` resolves the input against `cwd` and rejects anything outside the root, so `../x` and absolute paths fail. `read_file` checks `stat()` for a regular file and the size limit before reading. `write_file` writes the whole file, not an append or patch. `list_dir` sorts by name and marks directories.

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md) — declaration, schema, execution, and error results.

## Model Experience

### What the model sees

Three tools with simple JSON schemas. Results are plain text: file content, a write confirmation, or a list of names.

### Token effect

A read returns the full file; no pagination.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Text only.** Binary files and encodings other than UTF-8 are not handled.
- **No edit/patch tool.** Writing replaces the whole file.
- **No approval or sandbox.** The boundaries are the fs provider root, the working-directory check, and `fs/observation` (read-before-write); none of them is a security sandbox.
- **No ignore rules.** `list_dir` shows everything, including `.git` and `node_modules`.
- **One working directory per mount.** Changing directories means mounting again.

## Dev Note

The tools are a plain function, not a service: the bundle decides the working directory and when to unmount. Keeping them out of `agent`/`loop` means the same registry can host other tool sets later.
