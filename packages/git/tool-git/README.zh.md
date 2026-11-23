---
description: "只读 git 工具：git_status、git_diff、git_log，直接在工作目录执行，输出有上限。"
kind: "package-reference"
---

# @new-harness/tool-git

[English](README.md) | 中文

## Summary

`@new-harness/tool-git` 通过 `mountGitTools(ctx, { cwd })` 注册 `git_status`、`git_diff`、`git_log`。命令用 `execFile('git', ...)` 在工作目录执行——不走 shell、不需要审批；`path` 参数限制在该目录内。输出上限 128 KiB，命令超时 20 秒。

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

模型看到的工具：

- `git_status {}`——短状态加分支；
- `git_diff { staged?, path? }`——工作区或暂存区 diff；
- `git_log { limit? }`——oneline 提交，默认 10，最大 50。

## Understand the implementation

`git()` 包装 `execFile`，带超时与 1 MiB 内部缓冲；stdout 与 stderr 合并，再按 128 KiB 上限截断并标 `[truncated]`。结果第一行是 `exit <code>`，非零退出即 error。`git_diff` 在把相对路径放到 `--` 之后前，先确认它没有逃出 `cwd`。

## Further Exploration

- [`@new-harness/tool-shell`](../../shell/tool-shell/README.md)——带审批的通用命令。
- [`@new-harness/base`](../../bundle/base/README.md)——挂载这些工具。

## Model Experience

### What the model sees

三个只读 git 工具。状态与 log 紧凑；diff 可能很长但有上限。

### Token effect

diff 输出占主导；上限 128 KiB。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只读。** 没有 add、commit、checkout 或分支操作。
- **没有分页。** 大 diff 被截断，不拆分。
- **没有二进制 diff。** 沿用 git 的文本行为。
- **没有仓库发现。** 在给定 cwd 执行；子目录也可以，但没有多仓库扫描。
- **必须安装 git。** 缺失 git 会变成错误结果。

## Dev Note

git 足够常用，值得只读工具，而不是让每次状态检查都走 shell 审批。任何写操作仍然留在 shell 工具与其策略后面。
