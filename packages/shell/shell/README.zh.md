---
description: "shell service definition（ctx.shell）：执行命令并返回退出码、信号与有界输出。"
kind: "package-reference"
---

# @new-harness/shell

[English](README.md) | 中文

## Summary

`@new-harness/shell` 声明 `ctx.shell` service，只有一个 `run(request)` 方法。它不 spawn、不审批。Provider 决定命令跑在本地、沙箱、SSH 还是假实现；consumer（`run_command` 工具）决定谁能跑什么。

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
import { ShellService } from '@new-harness/shell'

class FakeShell extends ShellService {
  async run(request) {
    return { exitCode: 0, signal: null, output: `ran ${request.command}`, truncated: false, timedOut: false }
  }
}
```

## Understand the implementation

`ShellRequest` 带 `command`、可选 `cwd`、`timeoutMs`、`maxOutputBytes` 与 `AbortSignal`。`ShellResult` 带 `exitCode`、`signal`、合并后的 `output`、`truncated`、`timedOut`。Provider 执行自己的硬上限，可以再收窄请求。非零退出是正常结果，不是抛错。

## Further Exploration

- [`@new-harness/shell-local`](../shell-local/README.md)——本地 spawn provider。
- [`@new-harness/tool-shell`](../tool-shell/README.md)——审批与格式化。
- [`@new-harness/jobs`](../../jobs/jobs/README.md)——后台执行，目前仍与 provider 无关。

## Model Experience

### What the model sees

不直接看到；它看到 `run_command`。换 provider 改变命令在哪跑，不改变工具 schema。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只有一个方法。** 没有交互式 stdin、PTY、流式或 job control。
- **不控制环境。** Provider 继承或自选环境变量。
- **没有 shell 抽象。** 命令是 provider 解释的字符串。
- **审批不在这里。** Provider 不能执行策略；consumer 必须做。
- **沙箱是另一个 seam。** `ctx.shell` 本身没有沙箱能力；provider 在 spawn 前要问 `prepare`（`shell-local` 没有 sandbox 就拒绝执行），sandbox provider 单独挂载。

## Dev Note

这是 `ctx.fs` 之后的第二个 seam。重点相同：`tool-shell` 不该拥有进程启动，这样沙箱或远程 shell 是换 provider，而不是重写工具。
