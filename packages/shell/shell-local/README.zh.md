---
description: "本地 shell provider：用 shell 启动命令、合并 stdout/stderr、执行超时与输出上限。"
kind: "package-reference"
---

# @new-harness/shell-local

[English](README.md) | 中文

## Summary

`@new-harness/shell-local` 通过 `spawn(..., { shell: true })` 在默认目录实现 `ctx.shell`。它合并 stdout/stderr，在超时或取消时 kill，并按字节上限截断输出。审批不属于这个 provider。spawn 前必须让 sandbox（`agent.scopedSandbox` → `sandbox` 选项 → `ctx.sandbox`）`prepare` 命令；没有挂 sandbox 时返回退出码 126 与 `sandbox unavailable: no sandbox provider mounted`，不会不检查就执行。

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
import { LocalShellProvider } from '@new-harness/shell-local'

new LocalShellProvider(ctx, { cwd: process.cwd(), timeoutMs: 120_000 })
```

## Understand the implementation

构造时解析默认 cwd 与上限。`run` 校验命令，把请求里的超时/输出限制收窄到 provider 上限，用管道 spawn，并追加 chunk 直到输出上限；之后丢弃并标记 `truncated`。定时器 kill 子进程并置 `timedOut`；abort signal 也会 kill。`close` 时 resolve 结果；spawn 错误变成输出文本与 null 退出码。

## Further Exploration

- [`@new-harness/shell`](../shell/README.md)——service definition。
- [`@new-harness/tool-shell`](../tool-shell/README.md)——consumer。
- [`@new-harness/base`](../../bundle/base/README.md)——挂载这个 provider。

## Model Experience

### What the model sees

不直接看到；输出通过 `run_command` 回来。

### Token effect

受输出上限约束。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **没有 OS 隔离。** sandbox seam 是策略门；一旦 provider 放行，命令仍可读写默认 cwd 之外。
- **必须有 sandbox provider。** 没有挂载时 provider 拒绝执行（`exitCode 126`），没有「不检查」的模式。
- **没有环境隔离。** 子进程继承宿主环境。
- **没有 PTY 或 stdin。**
- **不保证清理进程树。** kill shell 后可能留下孙进程。
- **仅本地磁盘。** 远程执行需要另一个 provider。

## Dev Note

这个 provider 是参照实现，也是 shell seam 生效的证据：把它换成假实现，工具代码没改。
