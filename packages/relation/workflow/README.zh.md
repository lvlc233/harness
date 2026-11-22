---
description: "`workflow` 关系 kind 及其背后的 `ctx.workflowRelation` 查询：参与者顺序为 `[upstream, downstream]` 的依赖边，允许一个节点有多个上游、禁止成环，以及建立在 `@new-harness/relation` 之上的传递闭包查询 `upstream` / `downstream`。"
kind: "package-reference"
---

# @new-harness/relation-workflow

[English](README.md) | 中文

## 概述

`@new-harness/relation-workflow` 定义 `workflow` 关系 kind——一个 agent 依赖另一个，前者必须先于后者运行——并提供带两个闭包查询的 `ctx.workflowRelation`。它是 `@new-harness/relation` 的使用方，不是核心内置：挂载时它对关系注册表调用 `defineKind()`，断言仍然通过 `ctx.relations` 建立与撤销。

两个参与者，顺序为 `[upstream, downstream]`。一个节点可以有任意多个上游和任意多个下游，但边必须保持无环，所以这些断言描述的永远是一个 DAG。与查询只走一层的 [`relation-subagent`](../subagent/README.md) 不同，本包会沿边走：`upstream(agent)` 与 `downstream(agent)` 返回完整的传递闭包。调度、扇出、汇合，以及把 workflow 跑起来，属于 workflow 执行能力包。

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

本服务注入 `relations`，构造函数把 kind 注册到那个注册表上，因此必须挂在 [`@new-harness/relation`](../../core/relation/README.md) 之后。

```text
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import RelationRegistry from '@new-harness/relation'
import WorkflowRelation, { WORKFLOW_RELATION } from '@new-harness/relation-workflow'

const ctx = new Context()
await ctx.use(AgentRegistry)
await ctx.use(RelationRegistry)
await ctx.use(WorkflowRelation) // defines 'workflow', provides ctx.workflowRelation
```

`WORKFLOW_RELATION` 是 kind 名常量。导出的 `workflowKind(list)` 用一个返回当前断言的函数构造定义，成环检查就是这样读到图，而本包不必缓存它。

### 建立依赖边

```text
ctx.relations.relate(WORKFLOW_RELATION, [a, b])       // b depends on a
ctx.relations.relate(WORKFLOW_RELATION, [b, c])       // c depends on b
ctx.relations.relate(WORKFLOW_RELATION, [a, c])       // ok: a node may have several upstreams
ctx.relations.relate(WORKFLOW_RELATION, [c, a])       // RELATION_REJECTED: this edge would close a cycle
ctx.relations.relate(WORKFLOW_RELATION, [a])          // RELATION_REJECTED: exactly two participants
```

`relate()` 返回核心的 `RelationHandle`，所以 `handle.dispose()` 与 `ctx.relations.unrelate(id)` 和其他断言一样删除一条依赖。被拒绝的边从不落库，所以每次失败之后图仍然是无环的。

### 查询上游与下游

```text
ctx.workflowRelation.downstream(a) // [b, c] — transitive, deduplicated, sorted by id
ctx.workflowRelation.upstream(c)   // [a, b] — transitive, deduplicated, sorted by id
ctx.workflowRelation.upstream(a)   // [] when nothing depends before a
```

两个查询每次调用都遍历整张图，所以撤销立刻反映出来。结果是按设计传递的：`downstream(a)` 包含经过多跳才到达的节点，而不只是直接后继。查询返回的是 agent id 而不是边，所以结果不会告诉你哪一跳是直接的；需要边表时调用 `ctx.relations.list({ kind: WORKFLOW_RELATION })`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节讲本包如何实现上面的行为；可观察的约定已写在[使用本包](#use-this-package)里。

### 设计理念

本包不持有任何状态。kind 定义注册在 `ctx.relations` 上，随本服务的 fiber 一起卸载；成环检查通过构造它时传入的 `list` 函数拿到当前断言，两个查询每次调用都重新读 `ctx.relations.list({ kind: 'workflow' })`。关系注册表始终是断言的唯一拥有者，所以去重、事件、不可变与 agent 销毁清理在这里的表现与其他地方完全一致。

### 约束：无环

`validate` 先拒绝不是两个的参与者个数，再拒绝会成环的边。检查先由既有边建出上游到下游的邻接，再从新的下游向前走，走到新的上游就判失败；既然加边之前图是无环的，其他任何可达情形都产生不了环。失败是从 `validate` 抛出的普通 `Error`（`workflow relation "c" -> "a" would close a cycle`），核心把它包成 `RELATION_REJECTED`。

### 查询

`upstream(agent)` 反向沿边走：从当前节点出发，找出所有第二个参与者是它的断言，再从第一个参与者继续。`downstream(agent)` 把两个角色对调后正向走。两者都用 seen 集合与工作栈，所以共享祖先与菱形结构只访问一次，返回的都是去重、按 id 排序、冻结的数组。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `WORKFLOW_RELATION`、`workflowKind()`、带 `upstream` / `downstream` 的 `WorkflowRelation` 服务、`ctx.workflowRelation` 增强与默认导出 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [`src/index.ts`](src/index.ts)——kind 定义、成环检查、共用的遍历与两个查询都在一个文件里。
- [`tests/workflow.spec.ts`](tests/workflow.spec.ts)——三条行为契约：挂载时注册 kind、上下游传递查询、多上游与成环拒绝。
- [`@new-harness/relation`](../../core/relation/README.md)——本包建立断言的那个注册表。
- [`@new-harness/relation-subagent`](../subagent/README.md)——单父的有序 kind，它的查询有意停在直接子节点。

-----

<a id="model-experience"></a>
## 模型体验

本包不产生模型请求。模型看到什么由循环或 workflow 执行包决定，不由本包决定。

### 模型看到什么

没有直接关系。一条依赖边是一对有序 id；循环把这张 DAG 渲染成提示词里的计划、用它给工具调用排序，还是忽略它，都在本包之上决定。

### Token 影响

没有。本包返回 agent id，不发送任何东西。

### KV Cache 影响

没有。这里不持有提示词前缀、不持有历史、不持有缓存状态。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

这些是当前约定本身的约束，不是任务积压。

- **DAG 不是一次运行。** 这些边只记录顺序，这里没有任何东西调度、启动、重试或汇合 agent；由 workflow 执行包来跑这些边描述的图。
- **上游之间没有顺序。** 一个节点的多个上游是一个集合；没有先后、没有优先级、也没有汇入策略。属性由核心保存，在这里从不解释。
- **结果不区分距离。** `upstream` 与 `downstream` 只返回 id，不带深度或边信息，所以直接后继与远端节点看起来一样。
- **查询每次重算。** 每次调用都遍历整个 `workflow` 集合；没有邻接索引，也没有缓存的闭包。
- **成环检查只看本注册表。** 以别的 kind 建立的边，或建在另一个 `ctx.relations` 上的边，它都看不见。
- **参与者不经过 agent 注册表校验。** `relate()` 接受任何 branded id，所以 workflow 可以点名一个不存在的 agent。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁。
- `npm test`——`packages/**/tests/*.spec.ts` 下的契约测试。

本包是关系核心里有向、多父的参考使用方：一个 kind、一条无环检查、两个闭包遍历。执行属于建立在这套词汇之上的 workflow 包，不在这里。

</details>
