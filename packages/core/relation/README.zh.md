---
description: "`ctx.relations` 背后的 `RelationRegistry` 服务：kind 定义、agent 之间不可变的关系断言、`kind`/`participant` 查询、`relation/asserted` 与 `relation/retracted` 事件，以及参与者 agent 被销毁时的自动撤销。"
kind: "package-reference"
---

# @new-harness/relation

[English](README.md) | 中文

## 概述

`@new-harness/relation` 提供 `ctx.relations`：一个 `RelationRegistry` 服务，用来存放 agent 之间的关系断言，并按调用方定义的 kind 建立索引。一条断言说明一组 agent 以某个 kind 的名义、带着可选属性被声明有关系；它自带 `relation-<n>` id、kind 名、按调用方顺序保存的参与者列表、冻结后的属性（如果有），以及断言建立时的毫秒时间戳。

本包不给这条陈述附加任何形状：没有 from/to 字段、没有方向、没有基数上限、没有无环规则、没有遍历，也没有内置 kind。`[A, B]` 是「A 是 B 的父节点」、「B 是 A 的成员」还是「A 必须先于 B 运行」，完全由定义该 kind 的包在 `validate` 钩子和自己的查询里解释。注册表只负责身份、去重（同 kind 加同参与者顺序）、过滤、两个事件，以及 agent 被销毁时的清理。它不持久化，不调用模型，也不执行任何东西。

它注入 `agents`，所以必须先挂载 `@new-harness/agent`；kind 必须先定义才能使用：对未定义的 kind 调用 `relate()` 会以 `RELATION_UNKNOWN_KIND` 拒绝，只挂载本服务不会定义任何关系类型。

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

### 先挂载服务，再挂载任何 kind 包

`RelationRegistry` 继承 Cordis 的 `Service`，把自己注册为 `ctx.relations`，同时也是本包的默认导出。它声明 `static inject = ['agents']`，因为它在自己的 fiber 上监听 `agent/disposed`，并撤销所有点名该 agent 的断言。

```text
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import RelationRegistry from '@new-harness/relation'

const ctx = new Context()
await ctx.use(AgentRegistry)    // provides ctx.agents; the registry injects it
await ctx.use(RelationRegistry) // provides ctx.relations; defines no kind
```

挂载不启动任何东西，也不定义任何关系类型。三个关系包——[`@new-harness/relation-subagent`](../../relation/subagent/README.md)、[`@new-harness/relation-team`](../../relation/team/README.md) 与 [`@new-harness/relation-workflow`](../../relation/workflow/README.md)——都是使用方，各自在挂载时调用 `defineKind()`，所以必须挂在本服务之后。

### 定义关系 kind

`defineKind(kind)` 接收 `{ name, description?, validate? }`。名称必须是非空且不含空白的字符串，否则抛出 `RELATION_INVALID`。定义以冻结副本保存，`kinds()` 返回全部定义的冻结数组，按名称升序。

```text
const disposeKind = ctx.relations.defineKind({
  name: 'project',
  description: 'the agent belongs to a project',
  validate(participants, attributes) {
    if (participants.length !== 2) throw new Error('project relation needs exactly two participants')
  },
})

ctx.relations.kinds() // readonly RelationKind[], sorted by name
disposeKind()         // restores the previous definition, if any
```

返回的 disposer 会恢复被它覆盖的旧定义，原先没有定义时则删掉这个 kind；它只撤销自己那一次注册，所以销毁旧定义永远不会误删后来覆盖它的新定义。定义注册在服务挂载所在的 context 上，随拥有该 context 的插件一起卸载。

重定义名称只影响之后建立的断言。已建立的断言保留当初存下的 kind 字符串，也不会被重新校验。

### 建立、读取与撤销断言

`relate(kind, participants, options?)` 接收一个非空的 agent id 数组，返回带 `id`、`relation`、`dispose()` 的 `RelationHandle`。参与者可以是 1 元、2 元或 n 元，数组内不得重复；顺序原样保留，因为只有 kind 知道这个顺序是什么意思。`options.attributes` 以冻结的浅拷贝保存。

```text
const handle = ctx.relations.relate('project', [owner, worker], {
  attributes: { role: 'owner' },
})

handle.id         // 'relation-1', monotonic per registry
handle.relation   // frozen: id, kind, participants, attributes?, at
handle.dispose()  // retracts once; a second call is a no-op

ctx.relations.get(handle.id)                // Relation | undefined
ctx.relations.unrelate(handle.id)           // true the first time, false after
ctx.relations.list({ kind: 'project' })     // readonly Relation[]
ctx.relations.list({ participant: worker }) // every assertion naming worker
```

断言不可变：断言对象、参与者数组与属性都是冻结的。要改就撤销旧的、建立新的。`get()` 对未知 id 返回 `undefined`；`unrelate()` 在断言已经不存在时返回 `false`，不抛错；`list()` 在没有查询条件时返回全部断言，按建立时间再按 id 排序，结果是冻结数组。省略 `attributes` 时，存下的断言里根本没有 `attributes` 这个键。

### 观察事件

```text
ctx.on('relation/asserted', (relation) => {})
ctx.on('relation/retracted', (relation) => {})
```

两个事件都发在服务上下文上，唯一的参数是断言。`relation/retracted` 会在 `handle.dispose()`、`unrelate()`，以及 `agent/disposed` 之后的自动撤销时发出。定义、重定义或销毁 kind 都不发事件，查询同理。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节讲本包如何实现上面的行为；可观察的约定已写在[使用本包](#use-this-package)里。

### 设计理念

注册表只知道三件事：定义了哪些 kind（按名称索引的表）、存在哪些断言（按 id 索引的表）、某个 kind 加参与者顺序归哪条断言所有（去重索引）。这就是全部状态。把关系叫作树、图、DAG、集合或委派的一切，都是某个 kind 包读取 `list({ kind })` 之后按自己的规则给出的解释。

让接缝保持窄的是两个机制。kind 上的 `validate` 钩子在断言落库之前运行，所以 kind 包可以强制参与者个数、基数与无环，而核心不必学会这些词。查询 API 只按 `kind` 与 `participant` 过滤，所以 kind 包可以在它之上搭出有向、传递或聚合的查询，而核心不必长出遍历引擎。

### 断言是什么，不是什么

```text
relation-1  kind=subagent  participants=[A, B]  → A delegated to B           (interpreted by relation-subagent)
relation-2  kind=team      participants=[T, M]  → M is a member of T         (interpreted by relation-team)
relation-3  kind=workflow  participants=[U, D]  → U must run before D        (interpreted by relation-workflow)
relation-4  kind=note       participants=[X]     → unary; whatever that kind says
```

注册表从不把 `participants[0]` 读成「from」、把 `participants[1]` 读成「to」。它不知道断言的哪一端是父节点、一个节点是否允许有多个父节点、这些边是否成环，也不知道一个 kind 应该有几个参与者。1 元断言合法，10 元断言也合法；想拒绝其中之一的 kind 在 `validate` 里自己拒绝。

### 身份、去重与排序

id 是 `relation-<n>`，来自每个注册表内的计数器，撤销后也不复用；`at` 是断言落库时取的毫秒时间戳。

去重键是 kind 名加参与者序列，用 NUL 分隔，所以同样几个 agent 换个顺序就是另一条断言：

```text
relate('team', [T, M])  -> ok
relate('team', [T, M])  -> RELATION_DUPLICATE
relate('team', [M, T])  -> ok, and the kind decides what the reversed order means
```

属性不参与去重键。同一个 kind 加同一个参与者序列不能带两套不同属性各存一份；要换属性就撤销旧断言、建立新断言。`list()` 先按 `at` 再按 `id` 排序，因此结果遵循建立顺序。

### 拒绝与错误码

检查按固定顺序进行——kind 名、kind 查找、参与者、重复、最后是 kind 的 `validate`——所以 kind 名非法时即使 kind 同时未定义也报 `RELATION_INVALID`，而 kind 未定义会在检查参与者之前就报 `RELATION_UNKNOWN_KIND`。

| 错误码 | 触发条件 |
|---|---|
| `RELATION_INVALID` | kind 名为空或含空白；参与者不是非空数组；某个参与者不是非空字符串；同一个参与者出现两次 |
| `RELATION_UNKNOWN_KIND` | `relate()` 点名了一个从未定义过的 kind |
| `RELATION_DUPLICATE` | 已经存在同 kind、同参与者顺序的断言 |
| `RELATION_REJECTED` | kind 的 `validate` 钩子抛错；在那里抛出的 `RelationError` 保留自己的错误码与说明 |

四种都以 `RelationError` 的形式到达，带稳定的 `code` 字段。调用方按错误码分支，从不解析 message。

### agent 销毁时的清理

构造函数在服务 fiber 上订阅 `agent/disposed`。每销毁一个 agent，就撤销所有参与者包含它的断言，每撤销一条发出一次 `relation/retracted`。这是唯一的自动撤销路径：`relate()` 从不检查参与者是否存在、是否是活着的 agent，所以断言可以点名一个没有 agent 拥有的 id，并且直到显式撤销之前都不会有人清理它。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `RelationRegistry` 服务：kind 定义、断言表、去重索引、查询、事件、`ctx.relations` 增强与默认导出 |
| [`src/types.ts`](src/types.ts) | `RelationId`、`Relation`、`RelationKind`、`RelationQuery`、`RelateOptions`、`RelationHandle`、`RelationErrorCode`、`RelationError` |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

多数消费方看包级约定就够了；需要周边机制或设计出处时再读下面这些。

- [`src/index.ts`](src/index.ts)——定义、断言、去重索引、查询、事件与销毁清理都在一个文件里。
- [`src/types.ts`](src/types.ts)——领域词汇，以及四个错误码，不附带任何行为。
- [`tests/relation.spec.ts`](tests/relation.spec.ts)——十条行为契约：kind 定义、断言身份、去重、参与者校验、属性冻结、`validate` 拒绝、撤销、过滤、事件与 agent 销毁清理。
- [`@new-harness/relation-subagent`](../../relation/subagent/README.md)——在本约定之上加方向、基数规则与成环检查的 kind 包。

-----

<a id="model-experience"></a>
## 模型体验

本包不产生模型请求。模型看到什么由循环决定，不由本包决定。

### 模型看到什么

没有直接关系。断言是 agent 之间的账目：一个 id、一个 kind 名、若干 agent id，以及不透明属性。循环是否把几条断言变成提示词里的一段话、一条工具结果，还是什么都不做，由循环决定；本包只存下收到的东西，从不渲染。

### Token 影响

本包不计量也不产生。它不统计、不截断、不发送 token；token 开销取决于循环拿这些断言做了什么。

### KV Cache 影响

没有。本包不持有提示词前缀、不持有消息历史、不持有缓存状态。缓存行为属于循环以及它背后的提供方。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

这些是当前约定本身的约束，不是任务积压。

- **没有形状，也没有遍历。** 核心没有 from/to、没有方向、没有基数规则、没有成环检测，也没有祖先与后代。这些全部在 kind 包里，所以核心自己回答不了「这是不是一棵树」「这个节点下面有什么」。
- **参与者不经过 agent 注册表校验。** `relate()` 接受任何 branded `AgentId`，包括没有任何活着的 agent 拥有的 id。清理只在 agent 被销毁时发生，所以悬空的参与者会让它的断言一直留着。
- **去重忽略属性。** 同一个 kind 加同一个参与者序列不能携带两套属性；换属性是撤销加重新建立，不是更新。
- **断言不可变。** 没有改名、没有改属性、没有改参与者；变更永远是撤销再建立，id 与时间戳也随之改变。
- **kind 定义只在进程内。** 它们住在挂载 context 的内存里，插件卸载就消失；没有任何持久化，所以每个要断言某 kind 的进程都得自己定义它。
- **重定义是浅层的。** 改名或改形状的定义不会重新校验、也不会改写已存在的断言；它们保留旧的 kind 字符串与旧的参与者。
- **事件是全局的。** 所有 kind、所有 agent 共用一条 `relation/asserted` 与一条 `relation/retracted`；按 `relation.kind` 或参与者列表自己过滤。
- **没有持久化。** 断言在内存里；什么都熬不过重启，也无从回放。
- **没有上限。** 断言表与去重索引都无界，方法都是同步的、直接返回值。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁。
- `npm test`——`packages/**/tests/*.spec.ts` 下的契约测试。

本包是关系栈里形状中立的契约层。它的职责是存下 kind 包所说的意思，而不去学会那些意思；`packages/relation/` 下的三个关系包是参考使用方，上面描述的行为以十条契约测试为准。

</details>
