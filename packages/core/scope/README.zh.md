---
description: "基于 Cordis fiber 的作用域注册域：`createScope()`、`scopeOf()`，以及负责创建、索引、查询与级联销毁的 `ctx.scopes` 注册表。"
kind: "package-reference"
---

# @new-harness/scope

[English](README.md) | 中文

## 概述

`@new-harness/scope` 在 Cordis fiber 之上提供作用域注册域。`createScope(ctx, key)` 开一个空组件 fiber，并返回 `Scope`，它的 `ctx` 就是那条 fiber 的 context：通过它注册的一切——事件监听、effect、服务——都活在这个域里，并随域一起消失。销毁作用域就是销毁它的 fiber，而 Cordis 会把这条销毁级联到嵌套子域，所以父域一销毁就带走整棵子树。本包还提供 `ctx.scopes`：一个按 key 创建、索引、支持 `get`、`has`、`list`、`active`、`childrenOf` 的 `ScopeRegistry`。它不带自己的调度，不做事件路由或过滤，也不集成 agent：级联就是 fiber 级联，“活动”是显式的 `track()` 计数，不是扫描注册。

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

### 挂载注册表并打开作用域

`ScopeRegistry` 继承 Cordis 的 `Service`，把自己注册为 `ctx.scopes`，同时也是本包的默认导出。挂载它只提供注册表，第一次调用 `root()` 时才创建根作用域 `root`。`createScope(ctx, key)` 是更底层的入口，用于不按 key 登记的作用域。

```text
import { Context } from 'cordis'
import { ScopeRegistry, createScope } from './src/index.ts'

const ctx = new Context()
await ctx.use(ScopeRegistry) // provides ctx.scopes

const scope = ctx.scopes.create('turn-42') // child of the root scope
scope.ctx.effect(() => () => console.log('cleanup')) // runs when the scope dies
scope.ctx.on('record/append', (record, event) => { /* ends with this domain */ })
```

作用域 fiber 名为 `scope:<key>`，`scope.ctx` 就是它的 context，`scope.parent` 是创建时拥有那个 context 的作用域——在应用 context 上直接 `createScope(ctx, key)` 时为 `undefined`。

### 记录活动与创建子域

`active` 不检查注册内容，只报告 `track()` 的计数。`child()` 在本作用域自己的 fiber 下再开一个域。

```text
const release = scope.track() // count one activity for this domain
console.log(scope.active)     // true
const child = scope.child('step-1') // nested under scope.ctx
release()
console.log(scope.active, scope.disposed) // false false: the domain is still alive
```

作用域销毁后 `track()` 抛错；返回的 disposer 幂等，调两次只减一次。即使从未调用 `release`，已销毁的作用域也报告 `active` 为 `false`，所以 `active` 不会比 `disposed` 活得更久。

### 从注册表查询

```text
ctx.scopes.get('turn-42')                 // Scope | undefined
ctx.scopes.has('turn-42')                 // boolean
ctx.scopes.list()                         // every live scope, sorted by key
ctx.scopes.active()                       // only scopes with unreleased track() counts
ctx.scopes.childrenOf(ctx.scopes.root())  // direct children of the root
await ctx.scopes.root().dispose()         // cascades to every scope under it
```

`list()`、`active()`、`childrenOf()` 返回按 key 的 code-unit 升序排好的冻结数组。作用域一销毁就离开注册表，不论是自身销毁还是父域级联。key 在单个注册表内唯一：创建已存在的 key 会抛 `scope "<key>" is already registered`，抛之前先把刚建的候选域销毁，已存在的域不受影响。`root()` 首次访问时创建，被销毁后再次访问会重建。

### 查询某个 context 属于哪个作用域

```text
import { scopeOf } from './src/index.ts'

scopeOf(scope.ctx)          // the scope itself
scopeOf(scope.ctx.extend()) // a derived context belongs to the same scope
scopeOf(new Context())      // undefined: not inside any live scope
```

`scopeOf()` 沿 context 的 fiber 祖先向上走，返回最近的、仍然存在的作用域。于是嵌套跟随 context 嵌套：`createScope(derived, key)`（`derived` 来自 `scope.ctx.extend()`）产出的是 `scope` 的子域，而不是兄弟。销毁之后，`scopeOf()` 对被销毁的 context 以及随它级联消失的全部子域都返回 `undefined`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节讲本包如何实现上面的行为；可观察的约定已写在[使用本包](#use-this-package)里。

### 设计理念

本包把“注册该归哪”和“注册做什么”分开。它只有三样原语：一条 Cordis fiber、一个计数器，以及一张 context 到作用域的弱索引；销毁、嵌套与级联都用 Cordis 自己的 fiber 语义，不在这里重写。因此 `scope.ctx` 足以兜住 Cordis 能兜住的一切——effect、监听、服务——父域销毁也不可能留下活着的子域。

### fiber 级联

作用域的 fiber 用 `ctx.use({ name: 'scope:<key>', apply() {} })` 建在调用方给的那个 context 下。子域建在 `scope.ctx` 下，于是 fiber 树就是作用域树：

```text
app ctx
└─ scope:root        (root scope)
   ├─ scope:turn-42  (parent: root)
   │  └─ scope:step-1 (parent: turn-42)
   └─ scope:turn-43
```

作用域从自身 fiber 上的一个 effect 里把自己标记为已销毁：`fiber.ctx.effect(() => () => this.#markDisposed())`。显式 `dispose()` 与父域级联最后都会走到这个回调，所以被级联销毁的子域即使自己从未调用 `dispose()`，也会报告 `disposed: true` 并从 `scopeOf()` 里消失。在已销毁的 context 上创建作用域由 Cordis 自己拒绝（`inactive context`），在已销毁作用域的 context 上再注册 effect 同样如此。

### 活动记账

`active` 是 `!disposed && count > 0`，而 `count` 只经 `track()` 变化。这里不扫描 fiber 上的 effect 或监听：直接挂在 `scope.ctx` 上的注册会随销毁被清理，但不计入活动。对已销毁的作用域调 `track()` 会抛 `scope "<key>" has been disposed`，而不是安静地返回一个失效的 disposer。

### 注册表与 key

`ScopeRegistry` 持有一个 `Map<key, Scope>` 和惰性创建的根。`create(key, parent)` 先建 `(parent ?? root()).child(key)`，再登记。登记做两件事：拒绝重复 key（先销毁刚建的候选域），以及在作用域自己的 context 上挂一个 effect 来删注册表条目——只有条目仍指向该作用域时才删，所以 key 被复用后旧作用域的清理不会误删新域。`list()` 把 map 里的值按 key 排序；`childrenOf()` 在这个列表上按 `scope.parent` 过滤。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `createScope`、`scopeOf`、`ScopeRegistry`、context 到作用域的弱索引，以及 `ctx.scopes` 增强 |
| [`src/types.ts`](src/types.ts) | `Scope`：`key`、`ctx`、`parent`、`active`、`disposed`、`child()`、`track()`、`dispose()` |
| [`tests/scope.spec.ts`](tests/scope.spec.ts) | 十七条行为契约：创建、嵌套、活动记账、级联、注册表查询 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

多数消费方看包级约定就够了；需要周边机制或设计出处时再读下面这些。

- [`src/index.ts`](src/index.ts)——一个实现类加三个导出函数；整套机制就在一个文件里。
- [`tests/scope.spec.ts`](tests/scope.spec.ts)——十七条行为契约，覆盖级联、派生 context 与重复 key 拒绝。
- [`src/types.ts`](src/types.ts)——作用域暴露的五个属性与三个方法，以及各自的含义。

-----

<a id="model-experience"></a>
## 模型体验

本包从不接触模型请求。

### 模型看到什么

什么也看不到。作用域只给注册分组，不产生消息、提示词或工具声明。

### Token 影响

没有。本包不持有提示词文本，也不统计 token。

### KV Cache 影响

没有。作用域不影响请求前缀或消息顺序。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

这些是当前约定本身的约束，不是任务积压。

- **只有 `ScopedLayers` 被消费。** `@new-harness/tools` 用它做全局/scope 工具分层；`createScope`/`ScopeRegistry` 仍未接进 jobs、MCP 或 agent loop。
- **只有平坦 scope 层。** `ScopedLayers` 没有父子链合并或 `NamedEntries`；只是最小化的全局 + 精确 scope map。
- **没有事件路由或过滤。** 作用域只决定挂在其上的注册活多久，没有“向本作用域发事件”这回事，也没有按作用域隔离的事件通道；通过 `scope.ctx` 注册的监听活着时仍然看到全局事件流。
- **`active` 只知道被告知的部分。** 直接挂在 `scope.ctx` 上的注册会被正确销毁，但从不计数。长跑的工作必须用 `track()` 把自己括起来才能被看见。
- **key 只在注册表内有效。** `createScope()` 建的作用域根本不进注册表，`get()`/`has()`/`list()` 找不到它，只有 `scopeOf()` 能找到。两个注册表可以持有同一个 key。
- **父子关系来自 context。** 没有换父、摘离或移动作用域的操作。一个作用域的父域就是创建它时拥有那个 context 的作用域。
- **没有 upsert。** 重复 key 直接抛错；新建的候选域会被销毁，但调用方不能按 key 替换已有作用域。
- **销毁是终局。** 销毁后 `track()` 抛错，在已销毁的 context 上注册会以 Cordis 的 `inactive context` 失败。重复调用 `dispose()` 共用同一个 promise。
- **什么都熬不过进程。** 注册表在内存里；没有目录、导出或恢复。
- **异步工作不被跟踪。** 捕获了 `scope.ctx` 的 promise 在销毁后仍会继续跑，除非它自己检查 fiber 或信号；`dispose()` 只等 Cordis 拆完 fiber。
- **不认识 agent 与 record。** 本包不感知 agent；每个 agent 一个域只是调用方那边的 `agent.ctx.child(key)`。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁。
- `npm test`——`packages/**/tests/*.spec.ts` 下的契约测试。
- 本包没有演示脚本；`tests/scope.spec.ts` 就是可运行的参照。

本包刻意保持薄：如果一个行为既不是 fiber 生命周期，也不是 `track()` 计数或注册表查询，它就不属于这里。上面描述的行为以十七条契约测试为准。

</details>
