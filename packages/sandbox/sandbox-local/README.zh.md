---
description: "本地 sandbox provider：策略门（cwd/deny）、Linux bubblewrap、macOS Seatbelt、显式 full-access，以及平台不可用时的 fail-closed provider。"
kind: "package-reference"
---

# @new-harness/sandbox-local

[English](README.md) | 中文

## Summary

`@new-harness/sandbox-local` 提供 `ctx.sandbox` 的本地实现：一个只做策略检查的 `LocalSandboxProvider`（工作区边界 + 命令子串拒绝），以及真正的 OS 级 provider——Linux 用 `bwrap`、macOS 用 `sandbox-exec`、显式 `danger-full-access` 用 `FullAccessSandboxProvider`。平台没有 OS 实现或 runner 不可用时用 `UnavailableSandboxProvider` 失败关闭。Windows 的低完整性/ACL runner 在 `@new-harness/sandbox-windows-low`。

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

profile 的 `sandbox` 行走 `kind: 'os'` 时由 bundle 按平台选 provider；也可以直接实例化：

```text
import { LinuxBwrapSandboxProvider, MacosSeatbeltSandboxProvider } from '@new-harness/sandbox-local'

// Linux：read-only 或 workspace-write
new LinuxBwrapSandboxProvider(ctx, { root: process.cwd(), access: 'workspace-write' })

// macOS：workspace-write 允许写 root + 临时目录
new MacosSeatbeltSandboxProvider(ctx, { root: process.cwd(), access: 'workspace-write' })
```

`prepare(request)` 的 `request.access` 可以覆盖部署默认值：

- 部署默认 `workspace-write` 时，单次请求 `read-only` 会被收紧，返回的 `command` 是只读挂载/只读 profile；
- 部署默认 `read-only` 时，单次请求更宽的访问级别抛 `SandboxUnavailableError`，不会悄悄放宽；
- `danger-full-access` 只由 `FullAccessSandboxProvider` 承担；其它 provider 收到它会失败关闭。

profile 写法：

```json
{ "rows": [{ "id": "sandbox", "config": { "kind": "os", "access": "workspace-write" } }] }
```

Linux 需要安装 bubblewrap（`bwrap` 在 PATH 中）；macOS 使用系统 `/usr/bin/sandbox-exec`。缺失时 `prepare` 抛 `SANDBOX_UNAVAILABLE`，shell/jobs 不会 spawn。

## Understand the implementation

### Linux：bubblewrap

`bwrapArguments(access, root, cwd, command)` 是纯函数：先 `--ro-bind / /` 只读挂载宿主根，再挂 `/dev` 与 `/proc`；`workspace-write` 额外 `--tmpfs /tmp`、`--bind <root> <root>`、`TMPDIR=/tmp`。`read-only` 不 bind 工作区、不挂 tmpfs，所以 `/tmp` 也是只读。`prepare` 返回的 `command` 是 shell 安全的 `'bwrap' '--die-with-parent' ... -- /bin/sh -c '<cmd>'`；runner 缺失时错误消息点名 `bwrap`/Landlock。

### macOS：Seatbelt

`buildSeatbeltProfile(access, root, tempDir)` 生成 `(deny default)` 的 profile：读取、进程、网络保持放行，写只放 `file-write-data` 到 `/dev/null` 等 sink；`workspace-write` 再放 `file-write*` 到 root、`tempDir`、`/tmp`、`/private/tmp`。`prepare` 用 `sandbox-exec -p '<profile>' /bin/sh -c '<cmd>'` 包装；`sandbox-exec` 不可执行时失败关闭。

### full-access 与 unavailable

`FullAccessSandboxProvider` 只接受 `danger-full-access`（报告 `enforcement: 'full'`，因为它承诺的就是无隔离）；请求更窄访问级别时抛 `SandboxUnavailableError`。`UnavailableSandboxProvider` 在任何平台返回同样的失败关闭错误，供平台不支持时占位，避免「没有 provider → shell 拒绝」与「provider 假装放行」两种误报之间的空白。

## Further Exploration

- [`@new-harness/sandbox`](../sandbox/README.md)——seam 的访问级别与 enforcement 词汇。
- [`@new-harness/sandbox-windows-low`](../windows-low/README.md)——Windows OS runner。
- [`@new-harness/bundle-tools`](../../bundle/tools/README.md)——`sandbox` 行如何按 platform/config 选 provider。

## Model Experience

### What the model sees

Linux/macOS 上命令在 OS 隔离里执行，模型只看到正常 stdout/stderr 或写入被拒的错误输出；runner 缺失时看到 `SANDBOX_UNAVAILABLE` 文本，命令不执行。

### Token effect

成功调用无额外 token；失败文本进入历史直到压缩。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **Linux 只实现 bwrap，未实现 Landlock runner。** bwrap 不可用时错误提示提到 Landlock，但 v1 不会自动切到 Landlock；需要绝对可用的部署应显式安装 bwrap。真实 bwrap 参数只在 Linux 上执行，CI 用纯函数覆盖参数。
- **macOS profile 只限制文件写入。** 读取、网络、进程保持放行；`sandbox-exec` 本身是已弃用 API，但仍是可用的系统机制。
- **Windows 不走这个包。** ACL/低完整性实现见 `sandbox-windows-low`，enforcement 是 `partial`。
- **没有升权 API。** 更宽访问级别必须由上层显式选择另一个 provider/部署；单次调用不能越权。
- **临时区语义按平台不同。** Linux 是私有 tmpfs；macOS 共用宿主临时目录（允许 subpath）；两者都不等同于「任何写入都被拒绝」的 read-only 绝对语义。

## Dev Note

三个平台分别用各自的真实机制，不用「策略门 + 注释」冒充隔离。Linux/macOS 的参数与 profile 做成纯函数，是为了让当前 Windows 开发机也能测到它们；真正 spawn 的验收在平台 CI 或对应机器上跑。
