---
description: "approval service definition（ctx.approval）：决定命令能否执行，与发起工具解耦。"
kind: "package-reference"
---

# @new-harness/approval

[English](README.md) | 中文

## Summary

`@new-harness/approval` 声明 `ctx.approval`。`run_command`、`job_start` 等 consumer 调用 `decide(request)`；provider 拥有规则、交互与默认值。审批从每个工具自己的回调变成一个可替换的服务。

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
import { ApprovalService } from '@new-harness/approval'

class DenyAll extends ApprovalService {
  async decide() { return false }
}
```

Provider 注册为 `ctx.approval`；工具在没有显式 `approve` 时使用它。

## Understand the implementation

`ApprovalRequest` 带 `kind`（目前只有 `'command'`）、`command`、`cwd` 与发起工具名。`decide` 返回 boolean promise。service 不持有状态；串行化（例如终端提示）留在 consumer 或 provider。

## Further Exploration

- [`@new-harness/approval-policy`](../../policy/approval/README.md)——正则策略与 provider。
- [`@new-harness/tool-shell`](../../shell/tool-shell/README.md)——`ctx.approval` 的 consumer。
- [`@new-harness/jobs`](../../jobs/jobs/README.md)——`job_start` 的 consumer。

## Model Experience

### What the model sees

被拒时看到普通的 `isError` 工具结果（`command rejected: ...`）；放行时无变化。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只有命令。** 还没有文件写入或网络审批类型。
- **没有优先级链。** 最后注册的 provider 生效；没有多 provider 瀑布。
- **没有审计日志。** 决定不持久化。
- **没有 provider 之外的异步 UI。**
- **preset 只能配规则，不能换 provider。** 模式的 `approval.allow` / `deny` 交给已挂载的 provider，但模式不能替换 approval provider 本身。

## Dev Note

审批是 seam，因为策略既不属于 shell 工具，也不属于 CLI。保持为服务，Web 对话框、preset 或测试 provider 都能回答同一个问题。
