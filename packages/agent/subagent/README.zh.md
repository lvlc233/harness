---
description: "`ctx.subagents` 背后的 `SubagentRuntime` 服务：一次 activation 就是一次子 agent 执行，包含 provider seam、运行时树成员、深度限制与 child-first 释放。"
kind: "package-reference"
---

# @new-harness/subagent

[English](README.md) | 中文

## Summary

`@new-harness/subagent` 提供 `ctx.subagents`。**activation** 是一次子 agent 执行：provider 创建子 agent，运行时负责父子树、深度、投递、取消与 child-first 释放。`startActivation()` 返回 `SubagentActivation` 句柄——`childId`、`name`、`depth`、`result`、`send()`、`interrupt()`、`dispose()`——不是一条关系记录。父子关系就是这棵运行时树；没有全局关系存储。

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

### Mount and register a provider

`SubagentRuntime` 注入 `agents`。provider 决定子 agent 怎么创建、结果怎么取。

```text
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import SubagentRuntime from '@new-harness/subagent'

const ctx = new Context()
await ctx.use(AgentRegistry)
await ctx.use(SubagentRuntime)

ctx.subagents.registerProvider({
  name: 'local',
  async start(request) {
    const child = await ctx.agents.create({ driver: /* ... */ })
    child.send({ content: request.prompt, source: 'parent' })
    const result = child.whenIdle().then(() => ({
      childId: child.agent.id,
      content: 'done',
    }))
    return { child, result }
  },
})
```

### Start an activation

```text
const activation = await ctx.subagents.startActivation({
  parent: parent.agent,
  prompt: 'research this',
  label: 'researcher',
  maxDepth: 2,
})

await activation.result       // { childId, content }
activation.send('follow-up')  // 继续给子 agent 输入
activation.interrupt()        // 取消当前工作
await activation.dispose()    // 只关这一次执行
```

### Inspect the tree

```text
ctx.subagents.childrenOf(parent.agent.id)
ctx.subagents.activationOf(childId)
ctx.subagents.depthOf(childId)
await ctx.subagents.disposeDescendants(parent.agent.id)
```

## Understand the implementation

### What an activation owns

每次 activation 记录父、子、深度，并在三张表里登记：按 activation id、按子 id、按父 id。一个子 agent 同时只能有一次 live activation；同一个子再启动会以 `SUBAGENT_DUPLICATE_CHILD` 拒绝。深度是父深度 + 1，在 provider 启动前按 `maxDepth` 检查。

### Disposal order

`dispose()` 只释放一次 activation，幂等。父 agent 被销毁会触发 `disposeDescendants`，收集整棵子树并按深度从深到浅释放。子 agent 被外部销毁时只摘掉 activation 记录，不会重复 dispose。

### Events

`subagent/started` 与 `subagent/stopped` 携带 activation。没有消息事件：后续输入走子 agent 自己的 inbox。

## Further Exploration

- [`@new-harness/agent`](../../core/agent/README.md)——身份、inbox、相位与 driver seam。
- [`@new-harness/loop`](../../core/loop/README.md)——可以驱动子 agent 轮次的 driver。

## Model Experience

### What the model sees

暂时看不到。本包只暴露运行时 API；面向模型的委派工具还没做——工具执行上下文只有 `signal`，不知道调用方是哪个 agent。

### Token effect

本身没有；token 属于子 agent 的 driver。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **没有工具适配。** `delegate` 工具还不能安全注册，因为工具执行只带 `signal`，不带调用方 agent。
- **创建归 provider。** 本包不创建 agent、record 或 driver；这些都由 provider 负责。
- **只在内存。** activation 树不持久化；重启后没有 activation。
- **没有 continuation 协议。** 后续输入只是 `send()`；没有类型化会话或完成后恢复的契约。
- **没有结果关联。** `result` 何时 settle 由 provider 决定；运行时不会校验它与子 agent、prompt 是否对应。
- **没有容量限制。** `maxDepth` 限制深度，不限制并发 activation 数量。

## Dev Note

这个包存在，是因为 subagent 关系是运行时而不是记录：它有子进程、树、深度、投递、取消和释放顺序。句柄指向子执行，父子关系是运行时树。将来 team 若需要脱离单个子 agent 的长生命周期关系句柄，那是另一种形状，不应硬塞进这里。
