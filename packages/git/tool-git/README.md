---
description: "Read-only git tools: git_status, git_diff, and git_log, executed directly in the working directory with bounded output."
kind: "package-reference"
---

# @new-harness/tool-git

English | [中文](README.zh.md)

## Summary

`@new-harness/tool-git` registers `git_status`, `git_diff`, and `git_log` through `mountGitTools(ctx, { cwd })`. Commands run with `execFile('git', ...)` — no shell, no approval — inside the working directory; a `path` argument is confined to that directory. Output is capped at 128 KiB and commands time out after 20 s.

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
import { mountGitTools } from '@new-harness/tool-git'

mountGitTools(ctx, { cwd: process.cwd() })
```

Model-facing tools:

- `git_status {}` — short status with branch;
- `git_diff { staged?, path? }` — working tree or staged diff;
- `git_log { limit? }` — oneline commits, default 10, max 50.

## Understand the implementation

`git()` wraps `execFile` with a timeout and 1 MiB internal buffer; stdout and stderr are merged, then trimmed to the 128 KiB tool cap with a `[truncated]` marker. The result starts with `exit <code>` and is an error when the exit code is non-zero. `git_diff` validates a relative path is inside `cwd` before passing it after `--`.

## Further Exploration

- [`@new-harness/tool-shell`](../../shell/tool-shell/README.md) — general commands with approval.
- [`@new-harness/base`](../../bundle/base/README.md) — mounts these tools.

## Model Experience

### What the model sees

Three read-only git tools. Status and log are compact; diff can be long but is capped.

### Token effect

Diff output dominates; 128 KiB cap.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Read-only.** No add, commit, checkout, or branch operations.
- **No pagination.** A large diff is truncated, not split.
- **No binary diff.** Git's text behavior applies.
- **No repository discovery.** It runs in the given cwd; a subdirectory is fine, but there is no multi-repo scan.
- **Git must be installed.** Missing git is an error result.

## Dev Note

Git is common enough to deserve read-only tools rather than forcing every status check through shell approval. Any mutating git operation stays behind the shell tool and its policy.
