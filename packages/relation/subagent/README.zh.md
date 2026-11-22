---
description: "`subagent` 关系 kind 及其背后的 `ctx.subagentRelation` 查询：参与者顺序为 `[parent, child]` 的委派边，强制单父与无环，提供 `parentOf`、`childrenOf`，并说明它是 `@new-harness/relation` 的使用方而非核心内置。"
kind: "package-reference"
---

# @new-harness/relation-subagent

[English](README.md) | 中文

## 概述

`@new-harness/relation-subagent` 定义 `subagent` 关系 kind——一个 agent 把工作委派给另一个——并提供带两个有向查询的 `ctx.subagentRelation`。它是 `@new-harness/relation` 的使用方，不是核心内置：挂载时它对关系注册表调用 `defineKind()` 并附上 `validate` 钩子，断言本身仍然通过 `ctx.relations` 建立与撤销。本包只加词汇、约束与查询，别的什么都不加。

两个参与者，顺序为 `[parent, child]`。一个子节点至多一个父节点，且这些边不得成环。两条规则都在断言落库之前由 `validate` 检查，所以被拒绝的委派不会改变注册表，而是以 `RELATION_REJECTED` 上抛。本包不启动 agent、不投递任务、也不观察结果；启动子 agent 并把工作交给它，属于建立在本约定之上的委派能力包。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

### 挂在关系注册表之后

本服务注入 `relations`，构造函数在共享注册表上定义 kind，因此必须挂在 [`@new-harness/relation`](../../core/relation/README.md) 之后。

```text
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import RelationRegistry from '@new-harness/relation'
import SubagentRelation, { SUBAGENT_RELATION } from '@new-harness/relation-subagent'

const ctx = new Context()
await ctx.use(AgentRegistry)
await ctx.use(RelationRegistry)
await ctx.use(SubagentRelation) // defines 'subagent', provides ctx.subagentRelation
```

`SUBAGENT_RELATION` 是 kind 名常量。导出的 `subagentKind(list)` 用一个返回当前断言的函数构造同样的定义，`validate` 就是这样读到注册表状态，而本包不必自己再留一份副本。

### 建立委派边

```text
ctx.relations.relate(SUBAGENT_RELATION, [parent, child])       // participants are positional
ctx.relations.relate(SUBAGENT_RELATION, [parent, secondChild]) // ok: one parent, many children
ctx.relations.relate(SUBAGENT_RELATION, [otherParent, child])  // RELATION_REJECTED: child already has a parent
ctx.relations.relate(SUBAGENT_RELATION, [child, parent])       // RELATION_REJECTED: this edge would close a cycle
ctx.relations.relate(SUBAGENT_RELATION, [parent])              // RELATION_REJECTED: exactly two participants
```

`relate()` 返回核心的 `RelationHandle`，所以 `handle.dispose()` 与 `ctx.relations.unrelate(id)` 都能撤销这条边；删除一条委派与删除任何其他断言是同一个操作。属性原样交给核心并冻结保存，本包从不读取它们。

### 查询父节点与子节点

```text
ctx.subagentRelation.parentOf(child)    // AgentId | undefined
ctx.subagentRelation.childrenOf(parent) // readonly AgentId[], direct children, sorted by id
```

两个查询每次调用都读实时注册表，所以撤销立刻可见。`childrenOf` 只给直接子节点，已去重并冻结，不做遍历。`parentOf` 只返回一个 id，因为这个 kind 禁止第二个父节点。没有 `descendants`、没有 `siblings`、也没有 `pathTo`——遍历不属于本包。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节讲本包如何实现上面的行为；可观察的约定已写在[使用本包](#use-this-package)里。

### 设计理念

本包不持有任何状态。kind 定义注册在 `ctx.relations` 上，随本服务的 fiber 一起卸载；`parentOf` 与 `childrenOf` 是对 `ctx.relations.list({ kind: 'subagent' })` 的过滤。这样安排是有意的：关系注册表始终是断言的唯一拥有者，所以撤销、去重、事件与 agent 销毁清理的表现与其他任何 kind 完全一致。

### 约束：单父与无环

`validate` 按顺序拒绝三种情况：参与者个数不是两个；子节点已经作为既有 `subagent` 边的第二个参与者出现过；新边会成环。成环检查先由既有边建出父到子的邻接，再从新的子节点向前走，走到新的父节点就判失败。既然加边之前图是无环的，这一趟就足够。

两类失败都是从 `validate` 抛出的普通 `Error`；核心把它们包成 `RELATION_REJECTED` 并保留说明（`agent "c1" already has a subagent parent "p1"`、`subagent relation "p1" -> "c1" would close a cycle`）。校验失败的断言从不落库，所以断言表与去重索引都不会变。

### 查询

`parentOf(child)` 返回第二个参与者是 `child` 的第一条边，没有则返回 `undefined`。`childrenOf(parent)` 收集第一个参与者是 `parent` 的所有边的第二个参与者，去重、排序、冻结后返回。两者都遍历整个 `subagent` 集合；除了核心的 kind 过滤，没有别的索引。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `SUBAGENT_RELATION`、`subagentKind()`、`SubagentRelation` 服务、`ctx.subagentRelation` 增强与默认导出 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [`src/index.ts`](src/index.ts)——kind 定义、两条约束检查与两个查询都在一个文件里。
- [`tests/subagent.spec.ts`](tests/subagent.spec.ts)——三条行为契约：挂载时注册 kind、父子查询、单父与无环拒绝。
- [`@new-harness/relation`](../../core/relation/README.md)——本包建立断言的那个注册表，含去重与 agent 销毁清理。
- [`@new-harness/relation-workflow`](../workflow/README.md)——另一个有序 kind，允许多个上游并计算传递闭包。

-----

<a id="model-experience"></a>
## 模型体验

本包不产生模型请求。模型看到什么由循环或委派包决定，不由本包决定。

### 模型看到什么

没有直接关系。本包提供一个 kind 名与一个父子查询；一条委派边会变成系统提示词里的文字、一次交接指令，还是什么都不做，都在它之上决定。

### Token 影响

没有。本包既不统计也不发送 token；它从注册表返回 agent id。

### KV Cache 影响

没有。这里不持有提示词前缀、不持有历史、不持有缓存状态。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

这些是当前约定本身的约束，不是任务积压。

- **委派不是执行。** 这条边只记录父节点向子节点做了委派。这里没有任何东西创建、启动、取消或观察子节点，撤销这条边也不会销毁它。
- **没有传递查询。** `childrenOf` 只给直接子节点；祖先、后代、深度与路径都没有建模。需要闭包就自己沿 `childrenOf` 走，遍历能终止靠的是成环检查。
- **只允许单父。** 一个子节点不能被两个父节点委派；这个 kind 没有多父或 DAG 形态。那种形状用 `workflow` 边或别的 kind。
- **没有生命周期或角色语义。** 属性由核心保存、本包忽略：没有角色、没有优先级、没有任务载荷，除了断言自己的 `at` 也没有别的时间戳。
- **参与者不经过 agent 注册表校验。** `relate()` 接受任何 branded id，所以边可以点名一个不存在的 agent；只有当同 id 的 agent 之后被销毁时它才会被移除。
- **查询开销随边数增长。** 每次调用都过滤整个 `subagent` 集合；没有邻接索引。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁。
- `npm test`——`packages/**/tests/*.spec.ts` 下的契约测试。

本包是关系核心最小的参考使用方：一个 kind、一对 `validate` 规则、两个查询。保持这个规模——调度、任务投递与结果收集属于委派包，不在这里。

</details>
