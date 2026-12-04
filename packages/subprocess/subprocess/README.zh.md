---
description: "subprocess service definition（ctx.subprocess）：启动进程并暴露流、退出与 kill。"
kind: "package-reference"
---

# @new-harness/subprocess

[English](README.md) | 中文

## Summary

`@new-harness/subprocess` 声明 `ctx.subprocess`。`spawn(request)` 返回带 `stdout`、`stderr`、`exited` promise 与 `kill()` 的句柄。shell 执行、后台任务以及以后的远程/沙箱进程 provider 共用这个接口；超时、输出上限与审批留在 consumer。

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
import { SubprocessService } from '@new-harness/subprocess'

class Remote extends SubprocessService {
  spawn(request) { /* return streams + exited + kill */ }
}
```

## Understand the implementation

`SubprocessRequest` 带 command、可选 args、cwd、shell 标志与 env。`SubprocessHandle` 暴露 Node `Readable` 流，consumer 可以在不碰 provider 的情况下做字节上限。`exited` resolve `{ code, signal, error? }`；启动失败是结果而不是抛错。`kill` 可带信号。

## Further Exploration

- [`@new-harness/subprocess-local`](../subprocess-local/README.md)——本地 spawn provider。
- [`@new-harness/shell-local`](../../shell/shell-local/README.md)——shell consumer。
- [`@new-harness/jobs`](../../jobs/jobs/README.md)——后台任务 consumer。

## Model Experience

### What the model sees

不直接看到；它看到 `run_command` 与 `job_start`，行为随 provider。

### Token effect

这一层没有。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **流是 Node `Readable`。** 不是完全传输中立的进程 API。
- **没有 PTY 或 stdin 辅助。** 需要时由 consumer 处理。
- **不管理进程树。** kill shell 可能留下孙进程。
- **seam 本身没有沙箱语义。** 受限 provider（`windows-low`）实现了这个接口；隔离在 provider 里，不在 `spawn()` 里。
- **退出码只做 `null` 归一。**

## Dev Note

这个 seam 存在，是为了让 shell 与 jobs 不再各自拥有 `child_process.spawn`。远程或容器 provider 可以一次移动两个 consumer。
