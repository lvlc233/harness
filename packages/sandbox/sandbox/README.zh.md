---
description: "sandbox service definition（ctx.sandbox）：spawn 前放行、改写或拒绝命令；是策略 seam，不是 OS 隔离。"
kind: "package-reference"
---

# @new-harness/sandbox

[English](README.md) | 中文

## Summary

`@new-harness/sandbox` 声明 `ctx.sandbox`。它只有一个 `prepare(request)`：provider 可以放行命令、改写命令或 cwd，或者抛 `SandboxDeniedError`。它在 shell provider spawn 之前运行。这是策略 seam：实现以后可以加 OS 约束，但这个包本身不提供。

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
import { SandboxDeniedError, SandboxService } from '@new-harness/sandbox'

class DenyRm extends SandboxService {
  async prepare(request) {
    if (request.command.includes('rm ')) throw new SandboxDeniedError('rm is not allowed')
    return { command: request.command, cwd: request.cwd }
  }
}
```

## Understand the implementation

`prepare` 收到命令字符串与解析后的 cwd，返回 shell 实际要跑的命令/cwd。拒绝时抛错；shell provider 把它转成退出码 126、`sandbox denied: ...` 的结果，工具管线仍然把错误报告给模型。这个 service 不持有状态，也不做 I/O。

## Further Exploration

- [`@new-harness/sandbox-local`](../sandbox-local/README.md)——根目录限制加子串拒绝。
- [`@new-harness/shell-local`](../../shell/shell-local/README.md)——spawn 前调用 sandbox。
- [`@new-harness/preset`](../../preset/preset/README.md)——模式可以提供 `sandboxDeny`。

## Model Experience

### What the model sees

命令被拒绝时看到普通的 `sandbox denied: ...` 工具结果；放行时看不到额外信息。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **不是隔离。** 策略 provider 自己挡不住 `cd ..`、绝对路径或子进程。
- **不执行文件系统约束。** `ctx.fs` provider 是分开的。
- **没有资源限制。** CPU、内存、网络不在范围内。
- **不协商能力。** provider 不能声明自己做了哪些检查。
- **还没有容器/AppContainer 后端。** 这个 seam 是策略门；`windows-low` 提供 CLI 完整性标签，AppContainer/容器隔离仍是后续工作。

## Dev Note

这个 seam 存在，是为了以后加真正的沙箱时不用改 shell 工具。把它叫作策略门，是为了不夸大当前能力。
