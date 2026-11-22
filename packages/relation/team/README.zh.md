---
description: "`team` 关系 kind 及其背后的 `ctx.teamRelation` 查询：参与者顺序为 `[team, member]` 的成员边，严格两个参与者、两个方向都不设数量上限，以及建立在 `@new-harness/relation` 之上的 `membersOf` / `teamsOf`。"
kind: "package-reference"
---

# @new-harness/relation-team

[English](README.md) | 中文

## 概述

`@new-harness/relation-team` 定义 `team` 关系 kind——一个 agent 是某个团队 agent 的成员——并提供带两个成员查询的 `ctx.teamRelation`。它是 `@new-harness/relation` 的使用方，不是核心内置：挂载时它对关系注册表调用 `defineKind()`，断言仍然通过 `ctx.relations` 建立与撤销。

两个参与者，顺序为 `[team, member]`，此外不设任何限制：一个团队可以有任意多名成员，一名成员也可以属于任意多个团队。共享任务板、任务认领，以及团队真正干的协作工作，属于团队能力包；本包只记录谁属于哪里。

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

本服务注入 `relations`，构造函数把 `TEAM_KIND` 注册到那个注册表上，因此必须挂在 [`@new-harness/relation`](../../core/relation/README.md) 之后。

```text
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import RelationRegistry from '@new-harness/relation'
import TeamRelation, { TEAM_RELATION } from '@new-harness/relation-team'

const ctx = new Context()
await ctx.use(AgentRegistry)
await ctx.use(RelationRegistry)
await ctx.use(TeamRelation) // defines 'team', provides ctx.teamRelation
```

`TEAM_RELATION` 是 kind 名常量，`TEAM_KIND` 是定义本身；把它导出，别的包就能在另一个注册表上注册同一套词汇，或在测试里复用。

### 建立成员边

```text
ctx.relations.relate(TEAM_RELATION, [teamA, member])   // ok
ctx.relations.relate(TEAM_RELATION, [teamB, member])   // ok: a member may belong to several teams
ctx.relations.relate(TEAM_RELATION, [teamA, second])   // ok: a team may have several members
ctx.relations.relate(TEAM_RELATION, [teamA, member])   // RELATION_DUPLICATE: same kind, same order
ctx.relations.relate(TEAM_RELATION, [teamA])           // RELATION_REJECTED: exactly two participants
```

顺序就是约定。反过来写不会被拒绝——`[member, teamA]` 也是一条格式正确的 `team` 断言——但它从此读作「teamA 是 member 的成员」，`membersOf(member)` 也会那样报。撤销断言用 `handle.dispose()` 或 `ctx.relations.unrelate(id)`，与其他 kind 一样。

### 查询成员与团队

```text
ctx.teamRelation.membersOf(team)  // readonly AgentId[], members, sorted by id
ctx.teamRelation.teamsOf(member)  // readonly AgentId[], teams, sorted by id
```

两者都读实时注册表，去重、排序并冻结结果，所以撤销会在下一次调用时反映出来。查询只有一层：`membersOf` 不展开嵌套团队，`teamsOf` 也不沿层级上溯。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节讲本包如何实现上面的行为；可观察的约定已写在[使用本包](#use-this-package)里。

### 设计理念

本包不持有断言状态。`TEAM_KIND` 是一个带两行 `validate` 的常量定义；服务把它注册上去，两个查询过滤 `ctx.relations.list({ kind: 'team' })`。因此成员关系继承了核心提供的一切——去重、事件、不可变，以及参与者 agent 被销毁时的移除——无需重新实现其中任何一项。

### 约束

`validate` 只检查一件事：参与者个数恰好为两个。没有单团队规则、没有单成员规则、没有嵌套规则，也没有无环规则；团队只是一个用作第一个参与者的 agent id，所以团队里可以装本身也是团队的 agent。角色、等级与加入时间不属于这套词汇——属性由核心冻结保存，在这里没有任何含义。

### 查询

`membersOf(team)` 取第一个参与者是 `team` 的每条 `team` 边的第二个参与者；`teamsOf(member)` 取第二个参与者是 `member` 的每条边的第一个参与者。两者都经 `Set` 去重、排序、冻结。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `TEAM_RELATION`、`TEAM_KIND`、`TeamRelation` 服务、`ctx.teamRelation` 增强与默认导出 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [`src/index.ts`](src/index.ts)——kind 常量、个数检查与两个成员查询都在一个文件里。
- [`tests/team.spec.ts`](tests/team.spec.ts)——三条行为契约：挂载时注册 kind、一个团队多名成员、一名成员属于多个团队。
- [`@new-harness/relation`](../../core/relation/README.md)——本包建立断言的那个注册表。
- [`@new-harness/relation-subagent`](../subagent/README.md)——有序的对照 kind，加了本 kind 有意不做的单父与无环约束。

-----

<a id="model-experience"></a>
## 模型体验

本包不产生模型请求。模型看到什么由循环或团队包决定，不由本包决定。

### 模型看到什么

没有直接关系。一条成员边是一对 id；循环把它渲染成提示词里的名册，还是拿它去分发任务，都在本包之上决定。

### Token 影响

没有。本包返回 agent id，不发送任何东西。

### KV Cache 影响

没有。这里不持有提示词前缀、不持有历史、不持有缓存状态。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

这些是当前约定本身的约束，不是任务积压。

- **成员关系不是协作。** 这条边只记录一个 agent 属于某个团队。没有任务板、没有认领、没有消息传递，也没有随之而来的共享状态。
- **顺序是约定，方向不受强制。** 只校验个数，所以 `[member, team]` 会被接受，然后被每个查询反过来读。
- **没有嵌套规则。** 团队可以被断言为另一个团队的成员，也没有任何东西检测嵌套成环；两种情况下查询都只走一层。
- **除属性外没有角色或元数据。** 等级、权限与加入时间都没有建模；属性由核心保存，在这里从不解释。
- **参与者不经过 agent 注册表校验。** `relate()` 接受任何 branded id，所以成员关系可以点名一个不存在的 agent。
- **查询开销随边数增长。** 每次调用都过滤整个 `team` 集合；没有按团队建的索引。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁。
- `npm test`——`packages/**/tests/*.spec.ts` 下的契约测试。

本包是关系核心约束最少的参考使用方：一个 kind、一个个数检查、两个查询。协作功能属于建立在这套词汇之上的团队包，不在这里。

</details>
