---
description: "后台 shell 任务：job_start/job_list/job_output/job_kill，带审批与有界输出。"
kind: "package-reference"
---

# @new-harness/jobs

[English](README.md) | 中文

## Summary

`@new-harness/jobs` 挂载四个工具：`job_start`、`job_list`、`job_output`、`job_kill`。任务在工作目录执行 shell 命令，stdout/stderr 在内存累积到 256 KiB，暴露状态、退出码与时间戳。启动任务要过审批钩子；默认拒绝。审批之后命令还要过 sandbox（`agent.scopedSandbox` → `ctx.sandbox` → `sandbox` 选项）：root 与 deny 子串与 `run_command` 同一套规则，没有 sandbox 时拒绝启动而不是裸跑。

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
import { mountJobTools } from '@new-harness/jobs'

mountJobTools(ctx, { cwd: process.cwd(), approve: async () => true })
```

工具：

- `job_start { command }` → 任务信息 JSON；
- `job_list {}` → 全部任务与状态；
- `job_output { id, tail? }` → 状态行加输出；
- `job_kill { id }` → kill 并等退出。

## Understand the implementation

每个任务是 `shell: true`、`cwd`、合并 stdout/stderr 的子进程。10 分钟定时器会 kill；输出有上限与截断标记。`job_output` 返回 `running`、`exited`、`failed` 或 `killed`，可选退出码，以及累积文本。`job_kill` 发信号并等 `close`。卸载工具会 kill 所有任务。

## Further Exploration

- [`@new-harness/tool-shell`](../../shell/tool-shell/README.md)——带审批的前台命令。
- [`@new-harness/base`](../../bundle/base/README.md)——挂载这些工具并共享审批器。

## Model Experience

### What the model sees

四个工具。启动任务返回带 id 的 JSON；读取输出是显式操作，模型必须轮询或再次询问。

### Token effect

每个任务输出上限 256 KiB；读取可限制尾部长度。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **轮询。** 任务退出没有推送通知。
- **内存任务。** 重启后任务与输出全部丢失。
- **不保证 kill 整棵进程树。** 某些平台上子进程可能存活。
- **没有 stdin。** 任务只进不出（单向）。
- **没有持久化或调度。** 不是任务队列。

## Dev Note

任务存在，是因为有些命令很长，agent 不应该把整轮堵住。它们共享 shell 的审批 seam，让策略只有一处。
