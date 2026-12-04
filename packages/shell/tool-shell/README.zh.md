---
description: "`run_command` shell 工具：在 working directory 执行命令，带审批钩子、超时与有上限的合并输出。"
kind: "package-reference"
---

# @new-harness/tool-shell

[English](README.md) | 中文

## Summary

`@new-harness/tool-shell` 通过 `mountShellTool(ctx, { cwd, approve })` 注册 `run_command`。执行前先调用审批钩子；被拒绝的命令返回 `isError` 且不会执行。命令在给定 working directory 里通过平台 shell 执行，默认超时 120 秒、合并输出上限 64 KiB。退出码总会报告；非零退出与超时是 `isError` 结果，输出仍交给模型。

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
import { mountShellTool } from '@new-harness/tool-shell'

const ctx = new Context()
await ctx.use(ToolRegistry)
mountShellTool(ctx, {
  cwd: process.cwd(),
  approve: async ({ command }) => confirm(`run ${command}?`),
})
```

模型调用 `run_command { command, timeoutMs? }`。超时会被挂载时的 `timeoutMs` 封顶。

## Understand the implementation

命令以 `shell: true` 启动，管道与引号遵循平台 shell。审批调用串行化，避免并行工具调用同时抢终端。输出按到达顺序合并 stdout/stderr，超过字节上限后截断并标 `truncated`。结果第一行是 `exit <code> [signal] [timed out, truncated]`。

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md)——声明与执行。
- [`@new-harness/base`](../../bundle/base/README.md)——用 CLI 的审批回调挂载本工具。

## Model Experience

### What the model sees

一个 `run_command` 工具，参数是命令行与可选超时。结果是退出行加合并输出；拒绝是错误结果。

### Token effect

默认输出上限 64 KiB；长日志会被截断。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **命令文本不被解析。** `shell-local` 在 spawn 前调用 `ctx.sandbox.prepare()`：没有沙箱 provider 时命令不执行、结果是 `exit 126`（`sandbox unavailable: no sandbox provider mounted`）；挂载了 provider 时，root 外的 `cwd` 或命中的 deny 子串会被拒。命令字符串本身不检查，所以允许的 `cwd` 内的 `cd` 或绝对路径仍归策略层管——`sandbox-local` 是 spawn 前的策略门，不是 OS 隔离。
- **输出合并。** stdout 与 stderr 混在一起，没有单独通道。
- **kill 不保证整棵进程树。** 某些平台上子进程可能存活。
- **审批串行。** 并行工具调用要互相等提示。
- **不控制环境。** 命令继承 CLI 进程的环境变量。

## Dev Note

工具不拥有策略：它只问 `approve` 并报告事实。这样 CLI 可以实现 y/n、白名单或沙箱策略，而不需要改工具。

既没有 `approve`、也没有 per-agent 的 `scopedApproval`、也没有 `ctx.approval` 时，工具拒绝执行并返回 `no approval provider mounted; pass options.approve or --yes`：没配审批不等于允许。
