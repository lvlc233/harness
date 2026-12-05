---
description: "命令审批规则：deny 命中优先，其次 allow，都没有命中时走 fallback。策略只做判定，询问或执行由宿主负责。"
kind: "package-reference"
---

# @new-harness/approval-policy

[English](README.md) | 中文

## Summary

PolicyApprovalProvider adapts this policy to ctx.approval; the pure createApprovalPolicy function remains available.

`@new-harness/approval-policy` 把一条命令行判定为 `allow`、`deny` 或 `ask`。规则是正则；所有 `deny` 先检查，再检查 `allow`，都没命中时用 fallback（默认 `ask`）。策略不执行命令、不询问用户；宿主把 `ask` 接到自己的提示上。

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
import { createApprovalPolicy } from '@new-harness/approval-policy'

const policy = createApprovalPolicy({
  allow: [/^git (status|diff)\b/, /^npm test$/],
  deny: [/rm -rf/],
  fallback: 'ask',
})

policy.decide('git status --short') // 'allow'
policy.decide('rm -rf /')           // 'deny'
policy.decide('curl example.com')   // 'ask'
```

CLI：

```sh
npm run chat -- --allow "^git (status|diff)" --deny "rm -rf"
```

`--yes` 把 fallback 设为 `allow`；显式 `--deny` 仍然优先。

## Understand the implementation

规则用 `RegExp.test` 匹配原始命令字符串。`deny` 在 `allow` 之前判定，所以宽泛的 allow 无法覆盖显式 deny。没有规则命中时原样返回 fallback。策略是一个只有 `decide` 方法的纯对象：无状态、无 I/O，除 deny/allow 分组外没有规则顺序。

## Further Exploration

- [`@new-harness/tool-shell`](../../shell/tool-shell/README.md)——消费这些决定的 shell 工具。
- [`@new-harness/cli`](../../../apps/cli/README.md)——把 `ask` 映射成 `y/N` 提示。

## Model Experience

### What the model sees

不直接看到。模型看到 shell 结果；策略只决定命令执行还是被拒绝。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **原始字符串正则。** 不做 shell 解析、引号感知或参数规范化；`node -v` 与 `node   -v` 不同。
- **没有路径/cwd 范围。** 只匹配整条命令行。
- **没有持久化。** 规则来自宿主代码或 preset 的 `approval` 块，没有独立的审批配置文件。
- **不解释拒绝原因。** 拒绝就是拒绝，模型不知道哪条规则命中。
- **正则风险。** 写得不严谨的正则表达式可能匹配过多。

## Dev Note

本包是判定函数，不是审批 UI。保持纯函数让 CLI、将来的 Web host 与测试共享同一套规则语义，同时各自拥有提示方式。
