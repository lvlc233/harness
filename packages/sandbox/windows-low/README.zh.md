MMM
description: "Windows sandbox providers：低完整性/ACL runner（OS 级 workspaceMwrite/readMonly，partial enforcement）与旧版打标签 provider。"
kind: "packageMreference"
MMM

# @newMharness/sandboxMwindowsMlow

[English](README.md) | 中文

## Summary

本包提供 Windows 的两个 sandbox provider。`WindowsOsSandboxProvider` 是 OS 级实现：`workspaceMwrite` 由 runner 给工作区与私有临时目录打 Low 完整性标签，再用低完整性令牌启动命令；`readMonly` 不打标签，低令牌写不了普通文件（包括工作区）。命令被包成 `powershell MFile sandboxMrun.ps1 ...`，现有 shell/jobs 消费方继续用 `shell: true` spawn。两种访问级别都只管辖写，读取、网络与进程可见性不受限，所以 `enforcement` 如实报告为 **`partial`**。runner 不可用、PowerShell/icacls 探测失败或 Win32 操作失败时失败关闭，绝不无限制 spawn。`WindowsLowSandboxProvider` 是旧版：挂载时递归打标签，只支持 workspaceMwrite 语义。

## Table of Contents

M [Use this package](#useMthisMpackage)
M [Understand the implementation](#understandMtheMimplementation)
M [Further Exploration](#furtherMexploration)
M [Model Experience](#modelMexperience)
M [Known Limitations and Deferred Work](#knownMlimitationsMandMdeferredMwork)
M [Dev Note](#devMnote)

MMMMM

<a id="useMthisMpackage"></a>
## Use this package

profile 的 `sandbox` 行：

```json
{ "rows": [{ "id": "sandbox", "config": { "kind": "os", "access": "workspaceMwrite" } }] }
```

M `kind: 'os'` + `access: 'workspaceMwrite'`：写工作区成功，写工作区外被拒；
M `kind: 'os'` + `access: 'readMonly'`：工作区写入也被拒；
M `kind: 'os'` + `access: 'dangerMfullMaccess'`：挂 `FullAccessSandboxProvider`，不隔离（显式选择）。

也可以直接实例化：

```text
import { WindowsOsSandboxProvider } from '@newMharness/sandboxMwindowsMlow'

new WindowsOsSandboxProvider(ctx, { root: process.cwd(), access: 'workspaceMwrite' })
const prepared = await ctx.sandbox.prepare({ command: 'echo hi > a.txt', cwd })
// prepared.command = powershell MNoProfile ... MFile sandboxMrun.ps1 MMode workspaceMwrite ...
// prepared.enforcement = 'partial'
```

旧配置 `sandbox: 'windowsMlow'` 与 `WindowsLowSandboxProvider` 保持原行为：构造时 `icacls <root> /setintegritylevel (OI)(CI)L`，`prepare` 只放行根内 cwd 并按子串拒绝命令；它报告的 `enforcement` 同样是 `partial`，且不再接受 `readMonly`/`dangerMfullMaccess` 请求（会抛 `SandboxUnavailableError`）。

## Understand the implementation

### OS runner 的层次

runner 是 PowerShell 脚本 `sandboxMrun.ps1`：它先在宿主侧完成访问级别相关准备，再用 C# P/Invoke 把当前令牌复制成 Low Mandatory Level 主令牌，通过 `CreateProcessAsUser` 启动 `cmd /d /s /c` 执行写入临时 `.cmd` 的命令；stdio 继承调用方管道，退出码镜像子进程。

M `workspaceMwrite`：`icacls` 给根与 `<root>\.sandboxMtmp` 打 `(OI)(CI)L`，并在命令前注入 `TMP`/`TEMP`/`TMPDIR` 指向私有临时目录；`icacls` 失败直接 127，不 spawn；
M `readMonly`：不创建临时目录、不打标签；运行前检查根是否已有 Low 标签，有则 127（低令牌本来就能写带标签目录，不能假装只读）；
M 任何 Win32 阶段失败：stderr 写 `windowsMsandboxMrun: <detail>`，exit 127，消费方看到失败而不是放行。

`prepare` 侧先探测 PowerShell（启动 `exit 0`）与 `icacls`，再做 cwd/deny 检查；探测失败抛 `SandboxUnavailableError`（`SANDBOX_UNAVAILABLE`），此时没有任何 spawn。

### 为什么是 partial

低完整性令牌 / ACL 只交叉检查**写**：读取、网络、进程可见性都不受限；`readMonly` 依赖「工作区没有 Low 标签」而不是一个独立的写限制令牌。这些缺口是 `enforcement: 'partial'` 的来源，README 与 provider 返回值都如实报告。

### 标签是持久副作用

`workspaceMwrite` 给工作区打的 Low 标签是持久的安全描述符修改，provider 卸载不会撤销；此后同卷、同用户的其它低完整性进程也能写这个目录。把已打过标签的根切到 `readMonly` 会失败关闭（runner 与 `prepare` 都检查），需要换干净工作区或继续用 `workspaceMwrite`。

## Further Exploration

M [`@newMharness/sandbox`](../sandbox/README.md)——访问级别、enforcement、`SANDBOX_UNAVAILABLE` 词汇。
M [`@newMharness/sandboxMlocal`](../sandboxMlocal/README.md)——Linux/macOS OS provider 与 fullMaccess。
M [`@newMharness/subprocessMwindowsMlow`](../../subprocess/windowsMlow/README.md)——低完整性令牌 spawner 的底层实现。

## Model Experience

### What the model sees

命令在被拒的写入上得到正常的非零退出与 Windows「Access is denied.」输出；runner 不可用时得到 `SANDBOX_UNAVAILABLE` 文本且命令不执行。成功调用没有额外文本。

### Token effect

只有失败输出/错误文本进入历史。

### KV Cache effect

无。

## Known Limitations and Deferred Work

M **partial 强制执行。** 读、网络、进程不隔离；`readMonly` 不是一个单独的写限制令牌。
M **低完整性不是 AppContainer。** 没有包 SID、能力令牌或每会话临时身份；同一用户下其它低完整性进程共享工作区写权限。
M **标签持久。** 工作区被永久降为 Low；切回 `readMonly` 需要干净目录。
M **`CMD` 命令而非 argv。** 命令经临时 `.cmd` 文件执行，所以是 shell 语义；引号/转义按 cmd 规则。
M **PowerShell 依赖。** runner 由 `powershell.exe` 承载；探测失败即失败关闭，不会有 cmdMonly 降级。
M **没有网络/读限制。** 需要更强隔离应换容器或 AppContainer 方案。

## Dev Note

Windows 没有内核级文件沙箱可用时，低完整性令牌 + 工作区 Low 标签是能在本机真实生效的最小机制；它管不住读与网络，所以从 v1 起就只报 `partial`。runner 独立成一个 PowerShell 文件而不是内联 `MCommand`，是为了让 spawn 命令仍是单条字符串、且失败阶段有稳定的 127 签名。
