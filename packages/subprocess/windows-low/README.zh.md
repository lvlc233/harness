---
description: "用低完整性令牌运行命令的 Windows subprocess provider。"
kind: "package-reference"
---

# @new-harness/subprocess-windows-low

[English](README.md) | 中文

## Summary

`@new-harness/subprocess-windows-low` 实现 `ctx.subprocess`：每条命令通过 PowerShell 辅助脚本复制当前令牌、把完整性级别设为 Low（`S-1-16-4096`），再用 `CreateProcessAsUser` 启动 `cmd.exe`。低完整性进程不能写中/高完整性文件；读与网络不受限制。它是 Windows 写隔离 provider，不是 AppContainer。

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
import { WindowsLowSubprocessProvider } from '@new-harness/subprocess-windows-low'

new WindowsLowSubprocessProvider(ctx, { root: cwd })
```

`base` 用 `sandbox: 'windows-low'` 选择它；CLI 暴露 `--sandbox windows-low`。

## Understand the implementation

`spawn` 启动 `powershell.exe -File launch.ps1 -EncodedCommand <base64> -Cwd <path>`。辅助脚本把命令写成临时 `.cmd`，复制进程令牌、设置 Low 完整性标签，再用 `cmd /d /s /c` 启动并继承标准句柄。stdout/stderr 通过辅助进程管道返回，退出码等于子进程。启动失败以 `126` 退出，并在 stderr 写出阶段。

配套的 `sandbox-windows-low` 把工作目录标成 Low，低进程才能写它；不标的话，普通中完整性目录全部拒绝写。

## Further Exploration

- [`@new-harness/subprocess`](../subprocess/README.md)——seam 定义。
- [`@new-harness/sandbox-windows-low`](../../sandbox/windows-low/README.md)——给可写根打标签。
- [`@new-harness/shell-local`](../../shell/shell-local/README.md)——超时与输出上限。

## Model Experience

### What the model sees

低标签工作目录内 `run_command` 正常；写到目录外得到 `Access is denied`。文件工具仍跑在宿主进程，不受这个 provider 限制。

### Token effect

一条 `Access is denied` 工具结果就是普通工具输出。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只有写隔离。** Low 完整性不阻止读目录外文件、网络访问或运行任意程序。
- **不是 AppContainer。** 没有 per-app SID、能力模型或网络隔离。
- **需要 Windows + PowerShell。** 每次启动都用 `Add-Type` 编译 C#，首次延迟明显。
- **可能需要提权。** 在提升的宿主上测过；受限账户复制令牌可能失败（stage 5）。
- **kill 可能留下子进程。** 杀辅助进程不保证终止低完整性进程树。
- **一命令一辅助进程。** 没有 PTY、stdin 转发或常驻进程。
- **只有 `windowsHide`。** 没有桌面隔离。

## Dev Note

它存在，是为了让“sandbox”成为真实 OS 边界，而不是字符串黑名单。范围刻意很窄：需要读或网络隔离时，它不是正确工具。
