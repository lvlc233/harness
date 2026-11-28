---
description: "本地 subprocess provider，基于 child_process.spawn。"
kind: "package-reference"
---

# @new-harness/subprocess-local

[English](README.md) | 中文

## Summary

`@new-harness/subprocess-local` 用 `child_process.spawn` 实现 `ctx.subprocess`。它暴露子进程 stdout/stderr，在 close 时 resolve `exited`，把启动失败报告为 `{ code: null, error }`，并转发 `kill(signal)`。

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
import { LocalSubprocessProvider } from '@new-harness/subprocess-local'

new LocalSubprocessProvider(ctx)
```

## Understand the implementation

`spawn` 传 args、cwd、env、`shell` 与 `windowsHide`，stdio 为管道。settled guard 保证 `exited` 只 resolve 一次，在 `close` 或 `error` 中选一个。provider 不设超时、不限输出；这些由 consumer 做。

## Further Exploration

- [`@new-harness/subprocess`](../subprocess/README.md)——definition。
- [`@new-harness/shell-local`](../../shell/shell-local/README.md)——超时与输出上限。
- [`@new-harness/jobs`](../../jobs/jobs/README.md)——后台任务。

## Model Experience

### What the model sees

不直接看到。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **仅本地。** 没有 SSH、容器或沙箱。
- **没有 PTY。**
- **没有 stdin 便利方法。**
- **不清理进程树。**
- **未给 env 时继承宿主环境。**

## Dev Note

这是默认 provider，也是 shell/jobs 共用一个进程 seam 的证据。
