---
description: "本地 sandbox 策略 provider：cwd 限制在根目录内，按子串拒绝命令。"
kind: "package-reference"
---

# @new-harness/sandbox-local

[English](README.md) | 中文

## Summary

`@new-harness/sandbox-local` 是 `ctx.sandbox` 的策略 provider：拒绝根目录之外的 cwd，拒绝包含配置子串的命令。它不做进程隔离。它的用途是证明 sandbox seam 有一个真实 provider，并给模式一个策略钩子（`sandboxDeny`）。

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
import { LocalSandboxProvider } from '@new-harness/sandbox-local'

new LocalSandboxProvider(ctx, { root: process.cwd(), deny: ['rm ', 'del '] })
```

在预设里：

```yaml
sandboxDeny: ["rm ", "del "]
```

## Understand the implementation

`prepare` 解析请求的 cwd，要求它等于根目录或位于其下，然后扫描命令里每个非空 deny 子串。第一个命中就抛 `SandboxDeniedError`；否则原样返回命令与解析后的 cwd。provider 不持有状态，也不 spawn。

## Further Exploration

- [`@new-harness/sandbox`](../sandbox/README.md)——service definition。
- [`@new-harness/shell-local`](../../shell/shell-local/README.md)——调用 `prepare` 的 consumer。
- [`@new-harness/preset`](../../preset/preset/README.md)——`sandboxDeny` 字段。

## Model Experience

### What the model sees

被拦时看到 exit 126、`sandbox denied: ...` 的 `run_command` 结果。它可以换命令；什么都不会执行。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **子串检查很弱。** 大小写、引号、shell 语法都能绕过。
- **不检查路径参数。** 只限制 cwd。
- **没有子进程或文件系统隔离。**
- **没有 OS 后端。**
- **拒绝列表在 harness 生命周期内固定。**

## Dev Note

这个 provider 刻意简单且诚实：它演示 seam 与真实后端该填的形状，但不把自己宣传成安全边界。
