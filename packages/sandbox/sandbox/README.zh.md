---
description: "sandbox service seam（ctx.sandbox）：逐调用访问级别、强制执行强度、fail-closed 错误，以及 spawn 前放行/包装/拒绝命令的接口。"
kind: "package-reference"
---

# @new-harness/sandbox

[English](README.md) | 中文

## Summary

`@new-harness/sandbox` 声明 `ctx.sandbox`。provider 在 spawn 之前拿到一次调用的命令、cwd 与可选访问级别（`read-only` / `workspace-write` / `danger-full-access`），返回实际要跑的命令与 cwd，并报告本次的**强制执行强度**（`full` 或 `partial`）。它既可以只做策略门（`sandbox-local`），也可以返回包好的 OS runner 命令（Windows restricted-token runner、Linux `bwrap`、macOS `sandbox-exec`）。无法强制执行所请求的访问级别时必须抛 `SandboxUnavailableError`：调用方必须失败关闭，绝不无限制运行。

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
import { SandboxDeniedError, SandboxService, SandboxUnavailableError } from '@new-harness/sandbox'

class DenyRm extends SandboxService {
  async prepare(request) {
    if (request.command.includes('rm ')) throw new SandboxDeniedError('rm is not allowed')
    return { command: request.command, cwd: request.cwd, access: request.access ?? 'workspace-write', enforcement: 'partial' }
  }
}
```

访问级别：

| 访问级别 | 效果 |
|---|---|
| `read-only` | 拒绝写入（必要的 sink 除外） |
| `workspace-write` | 只允许写工作区根与 provider 定义的临时区 |
| `danger-full-access` | 不做隔离，直接 spawn |

`SandboxPrepared` 的 `access` / `enforcement` 是可选字段，老 provider 可以不报告；OS provider 应该如实填写。`enforcement: 'partial'` 表示 access 承诺的文件操作只被管辖了子集（Windows ACL / 低完整性档），需要绝对边界的消费方可以拒绝。

## Understand the implementation

`prepare` 收到 `{ command, cwd, access? }`，返回 `{ command, cwd, access?, enforcement? }`。拒绝（策略）抛 `SandboxDeniedError`；无法执行（能力）抛 `SandboxUnavailableError`，后者带 `code: 'SANDBOX_UNAVAILABLE'` 与请求访问级别，消息里写明缺哪个 runner。shell/jobs 消费方把两者都变成不执行的工具结果：前者是 `sandbox denied: ...`，后者是 `SANDBOX_UNAVAILABLE` 文本，**都不会 spawn**。

`command` 可以是已被 provider 包好的单条 shell 命令：Windows 上是 `powershell -File sandbox-run.ps1 ...`，Linux 上是 `bwrap ... -- /bin/sh -c '<cmd>'`，macOS 上是 `sandbox-exec -p '<profile>' /bin/sh -c '<cmd>'`。消费方继续用 `shell: true` spawn 即可，不需要知道 runner 的存在。

## Further Exploration

- [`@new-harness/sandbox-local`](../sandbox-local/README.md)——策略门、Linux bwrap、macOS Seatbelt、full-access 与 fail-closed provider。
- [`@new-harness/sandbox-windows-low`](../windows-low/README.md)——Windows 低完整性/ACL runner。
- [`@new-harness/shell-local`](../../shell/shell-local/README.md)——spawn 前调用 sandbox。
- [`@new-harness/preset`](../../preset/preset/README.md)——preset 可以提供 `sandboxDeny`。

## Model Experience

### What the model sees

命令被策略拒绝时看到 `sandbox denied: ...` 的工具结果；runner 不可用时看到 `sandbox access "<access>" is requested but no sandbox backend is usable on this host; refusing to run the command unconfined. ...`。放行时不额外报告 enforcement；需要审计的入口读 `SandboxPrepared`。

### Token effect

只有错误文本进入历史；成功调用没有额外 token。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只表达文件访问。** 网络、进程、系统调用、设备与凭据限制不在 seam 词汇里。
- **enforcement 是自报的。** provider 说 `full` 就按 `full` 展示，没有跨 provider 的独立验证；OS runner 的已知缺口应写进各自 README。
- **访问级别不能跨调用提权。** 部署默认更窄时，单次调用请求更宽访问级别必须被 provider 拒绝；需要升权应由上层审批流程发起一次新部署/新 provider，而不是在这里静默放宽。
- **一次调用只有一种执行形态。** 消费方仍按 `shell: true` spawn；需要 argv 精确控制的 CLI 包装不在 v1。
- **没有自动降级。** runner 缺失就是失败关闭，不会尝试风险更高的替代方案。

## Dev Note

这个 seam 从「spawn 前的策略门」升级为「逐调用执行计划」：provider 可以把命令包成 runner，也可以只检查。`enforcement` 的引入是为了不把 Windows ACL 这类部分强制执行说成完整隔离——README 与工具结果必须如实。
