---
description: "Discovery tools for the agent: find_files by glob and search_text by regular expression, both confined to one working directory and skipping vendor directories."
kind: "package-reference"
---

# @new-harness/tool-search

English | [中文](README.zh.md)

## Summary

`@new-harness/tool-search` registers `find_files` and `search_text` through `mountSearchTools(ctx, { cwd })` over the `ctx.fs` service. Both walk the working directory without following symlinks, skip `.git`, `node_modules`, and `.harness`, and cap results. `find_files` matches relative paths or basenames with `*`, `**`, `?`; `search_text` runs a JavaScript regular expression over UTF-8 files and returns `path:line: text` hits.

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
import { mountSearchTools } from '@new-harness/tool-search'

const ctx = new Context()
await ctx.use(ToolRegistry)
mountSearchTools(ctx, { cwd: process.cwd() })
```

Model-facing tools:

- `find_files { pattern, maxResults? }` — paths relative to the working directory;
- `search_text { pattern, include?, maxResults? }` — regex matches with file and line.

## Understand the implementation

The walk uses `ctx.fs.list`, skips symlinks and vendor directories, and stops at a depth limit (12). `find_files` converts the glob to a regular expression; patterns without `/` match the basename. `search_text` compiles the pattern (invalid regex is an error result), optionally filters by an include glob, skips files over 512 KiB or containing NUL bytes, and caps matches at 100 by default.

## Further Exploration

- [`@new-harness/tool-fs`](../tool-fs/README.md) — read, write, list.
- [`@new-harness/base`](../../bundle/base/README.md) — mounts these tools.

## Model Experience

### What the model sees

Two tools with small schemas. `find_files` returns a sorted path list; `search_text` returns `path:line: text` lines.

### Token effect

Results are line-capped; content is not summarized.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Glob subset only.** No braces, character classes, negation, or escaping of metacharacters.
- **No ignore files.** `.gitignore` is not read; `node_modules`/`dist` are hard-coded only partly.
- **Text only.** Binary files are skipped silently.
- **Whole-file scan.** No incremental index; every call walks the tree.
- **Regex danger.** Catastrophic backtracking is possible; the tool has no regex timeout.

## Dev Note

Search is deterministic and local: no ripgrep, no index, no external dependency. The walk and glob code are small enough to audit, and the limits keep a runaway repository from flooding the context.
