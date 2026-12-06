---
description: "`ctx.subagents` 背后的 `SubagentRuntime` 服务：一次 activation 就是一次子 agent 执行，包含 provider seam、activation 节点、深度限制与 child-first 释放；父子树本身在 `@new-harness/agent-relation`。"
kind: "package-reference"
---

# @new-harness/subagent

[English](README.md) | 中文

## Summary

`@new-harness/subagent` 提供 `ctx.subagents`。**activation** 是一次子 agent 执行：provider 创建子 agent，运行时负责 activation 节点、投递、取消与 child-first 释放。`startActivation()` 返回 `SubagentActivation` 句柄——`childId`、`name`、`depth`、`result`、`send()`、`interrupt()`、`dispose()`——不是一条关系记录。请求在 `route` 之外还可以带 `mode`（Agent 模式 id）；本包只把它转交给 provider，不解释它——模式解析与执行约束在 provider 与 loop。父子树、任何 agent 的深度与祖先/后代查询由 `@new-harness/agent-relation`（`ctx.agentRelations`）持有。边本身由 provider 在 `agents.create({ parent: request.parent })` 里建立，并随子 agent 的域销毁而摘除；本包只读这张图，不建边也不收回边。

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations](#known-limitations)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

### 挂载注册表并注册 provider

`SubagentRuntime` 注入 `agents` 与 `agentRelations`，所以两个注册表都要先挂。provider 决定子 agent 怎么创建、结果怎么取；创建时必须把父传进去，归属边才会存在。

```text
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import AgentRelationRegistry from '@new-harness/agent-relation'
import SubagentRuntime from '@new-harness/subagent'

const ctx = new Context()
await ctx.use(AgentRegistry)
await ctx.use(AgentRelationRegistry)
await ctx.use(SubagentRuntime)

ctx.subagents.registerProvider({
  name: 'local',
  async start(request) {
    // parent 决定归属边与子 agent 的域位置；注册表建边，子域销毁时摘边。
    const child = await ctx.agents.create({ parent: request.parent, driver: /* ... */ })
    child.send({ content: request.prompt, source: 'parent' })
    const result = child.whenIdle().then(() => ({
      childId: child.agent.id,
      content: 'done',
    }))
    return { child, result }
  },
})
```

### 启动一次 activation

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

### 查看这棵树

```text
ctx.subagents.childrenOf(parent.agent.id)
ctx.subagents.activationOf(childId)
ctx.subagents.depthOf(childId)
await ctx.subagents.disposeDescendants(parent.agent.id)
```

这些是本运行时 activation 的视图。要裸图——任意 agent 的父、祖先、后代——直接用 `ctx.agentRelations`。

## Understand the implementation

### 一次 activation 拥有什么

每次 activation 记录父、子和深度，并在两张表里登记：按 activation id、按子 id。一个子 agent 同时只能有一次 live activation；同一个子再启动会以 `SUBAGENT_DUPLICATE_CHILD` 拒绝。父子边由 provider 的 `agents.create({ parent: request.parent })` 建立，归子 agent 的域所有：销毁子 agent 时边一起消失，本包不再持有第二份。深度是派生量：`ctx.agentRelations.depthOf(parent) + 1`，在 provider 启动前按 `maxDepth` 检查。

### 释放顺序

`dispose()` 只释放一次 activation，幂等：删两张表的条目，再销毁子 agent 并发出 `subagent/stopped`；边随子 agent 的域一起消失，所以没有手工收回。父 agent 被销毁会触发 `disposeDescendants`，它向 `ctx.agentRelations` 要全部后代，把 id 映射回本运行时的节点，按深度从深到浅释放。子 agent 被外部销毁时只删条目，不会重复 dispose；它的边已经随域消失。

### Events

`subagent/started` 与 `subagent/stopped` 携带 activation。边变化由 `@new-harness/agent-relation` 单独以 `agent-relation/linked` 与 `agent-relation/unlinked` 广播。没有消息事件：后续输入走子 agent 自己的 inbox。

## Further Exploration

- [`@new-harness/agent-relation`](../relation/README.md)——本包读取的归属图：单父校验、派生深度/祖先/后代、连接事件。
- [`@new-harness/agent`](../../core/agent/README.md)——身份、inbox、相位与 driver seam。
- [`@new-harness/loop`](../loop/README.md)——可以驱动子 agent 轮次的 driver。

## Model Experience

### 模型看到什么

暂时看不到。本包只暴露运行时 API；面向模型的委派工具还没做——工具执行上下文只有 `signal`，不知道调用方是哪个 agent。

### Token 影响

本身没有；token 属于子 agent 的 driver。

### KV Cache 影响

无。

## Known Limitations

- **这里不声明工具。** 运行时不注册任何工具；`delegate`（以及 team 工具）在 `@new-harness/tool-subagent` 里，从工具上下文拿到调用方 agent 后调用 `ctx.subagents.startActivation()`。宿主想要不同的工具面要自己加适配。
- **创建归 provider。** 本包不创建 agent、record 或 driver；这些都由 provider 负责。
- **树不归本包。** 深度与祖先委托给 `ctx.agentRelations`，边归子 agent 的域所有；子 agent 一旦销毁，本运行时就不再能回答它。`depthOf()` 对不是本层 live 子的身份返回 `undefined`。
- **只在内存。** activation 节点与关系图都不持久化；重启后没有 activation。
- **没有 continuation 协议。** 后续输入只是 `send()`；没有类型化会话或完成后恢复的契约。
- **没有结果关联。** `result` 何时 settle 由 provider 决定；运行时不会校验它与子 agent、prompt 是否对应。
- **没有容量限制。** `maxDepth` 限制深度，不限制并发 activation 数量。

## Dev Note

这个包存在，是因为 subagent 关系是运行时而不是记录：它有子进程、投递、取消和释放顺序。句柄指向子执行，父子树现在是 `@new-harness/agent-relation` 里的一条边——这样拆开后图可以复用，activation 专属状态留在这里。将来 team 若需要脱离单个子 agent 的长生命周期关系句柄，应当去读那张图，而不是把那种形状硬塞进运行时。
