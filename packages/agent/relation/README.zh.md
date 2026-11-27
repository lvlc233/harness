---
description: "`ctx.agentRelations` 服务：第三方持有的 `AgentId` 单父归属图，负责自环/重复父/成环校验、深度/祖先/后代派生查询，以及 `agent-relation/*` 连接事件。"
kind: "package-reference"
---

# @new-harness/agent-relation

[English](README.md) | 中文

## 概述

`@new-harness/agent-relation` 提供 `ctx.agentRelations`：agent 之间的运行时归属图。它只存边、校验形状、回答派生查询并广播连接事件。它不拥有节点，从不调用 `dispose()`，也从不监听 agent 生命周期：图里只有边，清理归建立方。深度、祖先与后代都按边现算，不另存一份状态，因此只有一个事实来源。当前图是单父树：每个子最多一条入边的 `owner` 关系。

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

### 挂载注册表并连接两个 agent

`AgentRelationRegistry` 继承 Cordis 的 `Service`，把自己注册为 `ctx.agentRelations`，同时也是本包的默认导出。两端都是普通 `AgentId`，连接不需要活的 agent。

```text
import { Context } from 'cordis'
import AgentRelationRegistry from '@new-harness/agent-relation'

const ctx = new Context()
await ctx.use(AgentRelationRegistry) // provides ctx.agentRelations

const release = ctx.agentRelations.link(parent.id, child.id, { activation: 'activation-1' })
release() // removes the edge; idempotent
```

`link()` 返回幂等 disposer：第一次调用摘掉边并发出 `agent-relation/unlinked`，之后调用什么都不做。所以 disposer 属于它建的那条边——它不会去摘别人后来建立的边。

### 查询这张图

```text
ctx.agentRelations.parentOf(childId)          // AgentId | undefined
ctx.agentRelations.childrenOf(parentId)       // direct children, in link() order
ctx.agentRelations.ancestorsOf(agentId)       // nearest parent first
ctx.agentRelations.descendantsOf(agentId)     // parent first, depth-first
ctx.agentRelations.depthOf(agentId)           // 0 for a root
ctx.agentRelations.relations()                // every edge, in child insertion order
```

`childrenOf()`、`ancestorsOf()`、`descendantsOf()`、`relations()` 返回冻结数组。`descendantsOf()` 不含起点自身，父排在子之前，兄弟按 `link()` 顺序。`depthOf()` 沿父链数边：根为 `0`，任何节点的深度随边变化即刻改变。

### 读事件

```text
ctx.on('agent-relation/linked', (relation) => { /* relation.parent, relation.child, relation.at, relation.meta */ })
ctx.on('agent-relation/unlinked', (relation) => { /* the same frozen edge object */ })
```

两个事件携带同一个冻结的 `AgentRelation`，监听方可以按对象身份比较。`meta` 是建立方传入的东西，按引用保存，既不解释也不校验。

### 被拒绝的连接

```text
ctx.agentRelations.link(a, a)         // AgentRelationError: RELATION_SELF
ctx.agentRelations.link(a, b)         // ok
ctx.agentRelations.link(a, b)         // AgentRelationError: RELATION_DUPLICATE_PARENT
ctx.agentRelations.link(b, c)         // ok
ctx.agentRelations.link(c, a)         // AgentRelationError: RELATION_CYCLE
```

拒绝不会改动图：校验在写入边与发出事件之前完成。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节讲本包如何实现上面的行为；可观察的约定已写在[使用本包](#use-this-package)里。

### 设计理念

本包把“谁拥有谁”和“agent 是什么”分开。图由第三方持有，不由节点持有：`AgentRelationRegistry` 只认识 `AgentId` 字符串，关于 agent 别的什么都不知道。它不创建、不销毁、也不观察 agent——纸面上关系可以活得比节点久，注册表也不会察觉。这是有意为之：节点归属留在创建它的那层，所以本包不可能重复销毁或复活任何东西。

### 单父树校验

一条边是 `{ kind: 'owner', parent, child, at, meta? }`。校验在写入任何东西之前按固定顺序进行：

1. `parent === child` → `RELATION_SELF`。
2. 子已有入边 → `RELATION_DUPLICATE_PARENT`，同一父重复也一样。要重连必须先释放。
3. 子出现在父的祖先链上 → `RELATION_CYCLE`，这正是会闭合成环的那条边。

树只由通过的边搭建，所以父链一定有限，祖先遍历必然终止。环校验仍然显式扫一遍链，让调用方无法经由一条得靠校验走完的链来闭环。

### 存储

两个 map 就是整张图：

```text
byChild:  child key  → AgentRelation     // the incoming edge; enforces at most one parent
children: parent key → AgentRelation[]   // outgoing edges, in link() order
```

`parentOf` 就是一次 `byChild` 查找。`childrenOf` 映射有序出边数组。`relations()` 遍历 `byChild`，它按 child 插入有序，因此是“边建立顺序”的视图。`ancestorsOf` 沿 `byChild` 上行；`descendantsOf` 沿 `children` 深度优先下行；`depthOf` 数 `byChild` 跳数。三者都保留 `seen` 集合，让损坏的图——或一次防御性检查——不会无限循环。

### 清理归建立方

注册表没有 `dispose()`，也没有任何会摘边的生命周期钩子。唯一的移除路径是 `link()` 返回的 disposer。它用局部 `released` 标志保证幂等，`unlink()` 在删除前再确认当前入边仍是同一个对象，所以旧 disposer 不会碰到新边。摘除时用与 `linked` 相同的冻结关系对象发出 `agent-relation/unlinked`。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `AgentRelationRegistry`：`link()` 与 disposer、两张表、派生查询，以及 `ctx.agentRelations` / `agent-relation/*` 增强 |
| [`src/types.ts`](src/types.ts) | `AgentRelationKind`、`AgentRelation`、`AgentRelationErrorCode`、`AgentRelationError` |
| [`tests/relation.spec.ts`](tests/relation.spec.ts) | 七条行为契约：顺序、派生查询、错误码、幂等释放、meta、释放后查询清空 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

多数消费方看包级约定就够了；需要周边机制时再读下面这些。

- [`src/index.ts`](src/index.ts)——一个类、两张表、六个查询；整套机制就在一个文件里。
- [`src/types.ts`](src/types.ts)——边的形状、三个错误码与错误类。
- [`@new-harness/subagent`](../subagent/README.md)——第一个消费方：activation 节点留在那边，父子树与深度放在这里。
- [`@new-harness/agent`](../../core/agent/README.md)——身份、inbox，以及 subagent 层监听的销毁事件。

-----

<a id="model-experience"></a>
## 模型体验

本包从不接触模型请求。

### 模型看到什么

什么也看不到。这张图不产生消息、提示词或工具声明；读取它的委派工具是另一个包的事。

### Token 影响

没有。本包不持有提示词文本，也不统计 token。

### KV Cache 影响

没有。边不影响请求前缀或消息顺序。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

这些是当前约定本身的约束，不是任务积压。

- **只支持单父。** 图是树：每个子一条入边 `owner`。依赖 DAG（多父）不在本包；等有消费方需要时再做，而不是现在就放宽这个形状。
- **没有持久谱系。** 图在内存里，随进程消亡。没有目录、导出或历史亲子关系的恢复；持久谱系格式也等有消费方时再进本包。
- **注册表不拥有节点。** 它从不销毁 agent，也从不对 agent 死亡做反应。建立方忘了 disposer，边就留着——陈旧边是建立方的泄漏，不是注册表的。
- **`meta` 是不透明的。** 按引用保存，不校验、不克隆、不冻结。建立方在连接后改 meta 对象，后来的读者看到的就是改过的。
- **没有换父或移动。** 移动一个子意味着先释放旧边再建新边；没有原子的“替换父”操作。
- **只有一种边。** 只有 `owner`。兄弟、委派、监督等种类都还没有建模。
- **事件没有顺序承诺。** `agent-relation/linked` 在边可读之后发出，所以监听方看到一致的图；但监听方之间的顺序是 Cordis 的事，不是本包的。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁。
- `npm test`——`packages/**/tests/*.spec.ts` 下的契约测试。
- 本包没有演示脚本；`tests/relation.spec.ts` 就是可运行的参照。

本包刻意保持薄：如果一个行为既不是边、形状校验、派生查询，也不是事件，它就不属于这里。它是从 `@new-harness/subagent` 抽出来的——那个包原来自己持有父子树和深度表；现在它只留 activation 节点，树交给这里。深度最能说明这次拆分：它原来是 subagent 运行时里的一个 `Map`，现在每次调用都从边现算。

</details>
