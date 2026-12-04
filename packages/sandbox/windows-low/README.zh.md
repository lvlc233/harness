---
description: "把工作目录标成低完整性并限制命令 cwd 的 Windows sandbox provider。"
kind: "package-reference"
---

# @new-harness/sandbox-windows-low

[English](README.md) | 中文

## Summary

`@new-harness/sandbox-windows-low` 为 Windows 实现 `ctx.sandbox`。构造时执行 `icacls <root> /setintegritylevel (OI)(CI)L`，把工作目录标成 Low 完整性；`prepare` 拒绝越出 root 的 cwd，并拒绝包含配置 `deny` 子串的命令（与 `sandbox-local` 同语义——低完整性只限制写、不限制读与网络，命令护栏不能省）。配合 `subprocess-windows-low`，命令可以写工作目录，写到外面被系统拒绝。它不限制读或网络。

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
import { WindowsLowSandboxProvider } from '@new-harness/sandbox-windows-low'

new WindowsLowSandboxProvider(ctx, { root: cwd, deny: ['rm '], labelRoot: true })
```

`base` 用 `sandbox: 'windows-low'` 挂载它。

## Understand the implementation

构造时检查 `process.platform === 'win32'`、解析 root，并按需用 `icacls` 递归打 Low 标签。`prepare` 解析 cwd，计算 `relative(root, cwd)`，对含 `..` 或绝对剩余部分的路径抛错；然后拒绝包含任一 `deny` 子串的命令。命令原样返回。打标签是对工作区的持久 ACL 副作用：provider 销毁不会撤销，被打过的工作区此后任何低完整性进程都能写；由别处负责标签时用 `labelRoot: false` 关闭。

## Further Exploration

- [`@new-harness/sandbox`](../sandbox/README.md)——seam 定义。
- [`@new-harness/subprocess-windows-low`](../../subprocess/windows-low/README.md)——配套令牌 provider。
- [`@new-harness/shell-local`](../../shell/shell-local/README.md)——consumer。

## Model Experience

### What the model sees

工作目录内命令正常；目录外写操作在 OS 层得到 `Access is denied`。cwd 校验失败会在 spawn 前变成 sandbox 错误。

### Token effect

拒绝输出或 sandbox 错误都是普通工具内容。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只有写隔离。** 允许读目录外文件与网络；MCP/LSP/插件与文件工具不受限。
- **不是 AppContainer。** 没有能力 SID 或网络策略。
- **持久 ACL 改动。** `labelRoot: true` 会改变工作区完整性标签，不会自动恢复。
- **递归打标签成本。** 大工作区启动会慢。
- **不校验每条命令路径。** 只检查 cwd；命令仍可引用其它路径（写被完整性拦住，读不受限）。
- **仅 Windows。**
- **依赖 `icacls`。** 标准 Windows 有，但精简镜像可能移除。

## Dev Note

标签才是边界；cwd 检查只是防止 provider 声称在隔离一个无关目录。两个职责分开。
