---
description: "作用域身份、由 fiber 拥有的生命周期、近 → 远的域链、分层注册与按域派发的事件过滤。"
kind: "package-reference"
---

# @new-harness/scope

[English](README.md) | 中文

## 概述

`@new-harness/scope` 在 Cordis fiber 之上给三件事：身份、生命周期、分层。`Scope` 是一个冻结的 `{ key, ctx }` 对。`createScope(ctx, key)` 开一条名为 `scope:<key>` 的空组件 fiber，并把它那条 fiber 的 context 当作域本身交回来，于是通过 `scope.ctx` 注册的一切——effect、监听、服务——都活在域里，并随域一起消失。`scopeOf(ctx)` 回答某个 context 归哪个存活域，`chainOf(scope)` 沿 fiber 树给出近 → 远的域链；因此嵌套就是 context 嵌套，父域销毁会级联到整棵子树。`ScopedLayers<T>` 解析“一层全局注册加各域覆盖层”的注册，层键是 `Scope` 对象而不是字符串。`scopeTarget(scope)` 把域包装成事件派发载体，它的 `[Context.filter]` 让一次派发只到达派发域的祖先与自身。本包不带自己的调度、不新增注册表、不集成 agent：生命周期就是 fiber 生命周期，域链就是 fiber 链。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制](#known-limitations)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

### 打开一个域

```text
import { Context } from 'cordis'
import { createScope } from './src/index.ts'

const ctx = new Context()
const domain = createScope(ctx, 'turn-42')
domain.ctx.effect(() => () => console.log('cleanup')) // 域销毁时执行
domain.ctx.on('record/append', (record) => { /* 随本域一起结束 */ })
```

作用域 fiber 名为 `scope:<key>`，`domain.ctx` 就是它的 context。`Scope` 对象被冻结，只暴露两个成员：`key` 是标签，从不参与查找；`ctx` 是域本身。没有 `parent`、`child()` 或 `dispose()`；域在它的 fiber 结束时结束。

```text
await domain.ctx.fiber.dispose() // 域消失，注册在它上面的一切也消失
```

### 查询归属与域链

```text
import { chainOf, scopeOf } from './src/index.ts'

scopeOf(domain.ctx)           // 域本身
scopeOf(domain.ctx.extend())  // 派生 context 归属同一个域
scopeOf(new Context())        // undefined：不在任何存活域里
chainOf(domain)               // 顶层域的链只有 [domain]
```

`scopeOf()` 沿给定 context 的 fiber 祖先向上走，返回最近的、仍然存活的已登记域。派生 context（`extend()`、`isolate()`、`intercept()`、shadow）与它来源的 context 共享同一条 fiber，所以解析到同一个域。嵌套就是 context 嵌套：`createScope(domain.ctx, key)` 产出的是 `domain` 的子域，不是兄弟。

因为链走的是 fiber 树而不是另存的 parent 字段，销毁一个域只摘掉它自己的登记。域被销毁后，那个 context 仍挂在存活的祖先域下，所以 `scopeOf()` 对它返回那个祖先；直到它上方没有任何存活域，才返回 `undefined`。

```text
const outer = createScope(new Context(), 'outer')
const inner = createScope(outer.ctx, 'inner')

chainOf(inner)   // [inner, outer]——近 → 远，含自身
await outer.ctx.fiber.dispose()
scopeOf(inner.ctx) // undefined：整条链都没了
```

### 解析分层注册

`ScopedLayers` 持有一层全局注册，加上每个域一层。读取时沿 `chainOf()` 从近到远找，都没有再回退到全局层。

```text
import { ScopedLayers } from './src/index.ts'

const layers = new ScopedLayers<string>()
layers.insert(undefined, ctx, 'greeting', 'global')     // 全局层
layers.insert(domain, ctx, 'greeting', 'scoped')        // 域层
layers.get(domain, 'greeting')       // 'scoped'
layers.get(undefined, 'greeting')    // 'global'
layers.entries(domain)               // [['greeting', 'scoped']]
```

`insert(scope, owner, name, value)` 通过 `owner.effect(...)` 写入，所以这次注册与它的撤销都归 owner context 所有：owner 销毁时只删自己那一笔。名称在同一层内唯一；向同一层插入重名会在写入前抛错。域层在第一次插入时创建，在最后一项被撤销或域 fiber 被销毁时删除。层以 `Scope` 对象为键，因此用同一个 `key` 新建的域从空层开始。

`own(scope)` 返回恰好那一层的只读视图，没有层时是 `undefined`。`entries(scope)` 先取全局层，再按最远到最近合并域链，近层覆盖远层，结果的插入顺序跟随它合并过的层。

### 在域链内派发事件

```text
import { scopeTarget } from './src/index.ts'

ctx.emit(scopeTarget(domain), 'record/append', record)
ctx.parallel(scopeTarget(domain), 'record/flush')
```

`scopeTarget(scope)` 返回一个实现 `[Context.filter]` 的对象。Cordis 用注册每个监听的那个 context 调用它：监听者不属于任何域时放行；否则仅当监听者的域在 `chainOf(scope)` 里——即派发域的祖先或自身——才放行。兄弟与后代收不到这次派发。过滤作用于这一次派发调用，不作用于注册：监听仍注册在全局事件流上，不带载体发出的事件照常收到。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节讲本包如何实现上面的行为；可观察的约定已写在[使用本包](#use-this-package)里。

### 设计理念

本包把“域是什么”和“注册做什么”分开。它唯一的身份来源是一条 Cordis fiber，以及一张从 `fiber.ctx` 到 `Scope` 的弱索引；销毁、嵌套、级联与事件过滤都用 Cordis 自己的 fiber 与派发语义，不在这里重写。因此 `scope.ctx` 足以兜住 Cordis 能兜住的一切，父域销毁也不可能留下活着的子域。

```text
app ctx
└─ scope:harness          （顶层域）
   ├─ scope:agent:1
   │  └─ scope:step-1
   └─ scope:agent:2
```

### 身份与查找

`createScope(ctx, key)` 用 `ctx.use({ name: 'scope:<key>', apply() {} })` 建 fiber，冻结 `{ key, ctx }`，并以 `fiber.ctx` 为键登记进弱索引。`scopeOf()` 与 `chainOf()` 沿 `fiber.parent.fiber` 向上走，当某条 fiber 的 parent 指回它自己——根 fiber——时停止。查找用 `fiber.ctx` 而不是传进来的那个 context，派生 context 与 isolate 因此解析到同一个域。

索引项由域自身 fiber 上的一个 effect 摘除：`scope.ctx.effect(() => () => { scopes.delete(scope.ctx) })`。显式 `fiber.dispose()` 与父域级联都会跑到这个 disposer，所以被级联销毁的子域即使自己从未调用销毁，也会从查找里消失。在已销毁的 context 下创建域会以 Cordis 的 `inactive context` 失败，在已销毁域的 context 上注册 effect 同样如此；本包不捕获这两个错误。

### 分层解析

`ScopedLayers` 用 `Map<name, T>` 存全局层，用 `Map<Scope, Map<name, T>>` 存域层。`get()` 沿 `chainOf(scope)` 从近到远走，返回第一个含有该名称的层，最后回退到全局 map；`entries()` 从全局条目开始，按最远到最近写入域层，于是近层遮蔽远层，新名称按远 → 近的顺序追加。`insert()` 先查目标层重名再写入，写入与撤销都在 `owner` context 的 effect 里执行。撤销只删自己那笔（`target.get(name) !== value` 时不动别人的条目），并在层变空且仍是同一个 `Map` 实例时删除域层。

域层首次创建时会在 `scope.ctx` 上多注册一个 effect：域 fiber 销毁时，它把整层删掉。因此向已销毁的域 `insert()` 会从这个 effect 抛出 Cordis 的 `inactive context`，而不会写进死层。

### 按域派发

`scopeTarget()` 返回一个普通对象，它的 `[Context.filter]` 对 Cordis 逐个考虑的监听者执行：取 `scopeOf(listenerCtx)`，监听者无域则放行，否则仅当 `chainOf(dispatchScope).includes(listenerCtxDomain)` 时放行。过滤在 `_resolve()` 里生效，作用于把该对象作为 `thisArg` 传入的 `emit`、`parallel`、`serial`、`bail`、`waterfall` 调用。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `createScope`、`scopeOf`、`chainOf`、`ScopedLayers`、`scopeTarget`，以及 context 到作用域的弱索引 |
| [`src/types.ts`](src/types.ts) | `Scope`：`key` 与 `ctx` |
| [`tests/scope.spec.ts`](tests/scope.spec.ts) | 十二条行为契约：创建、链、级联、销毁后的查找、分层解析与回收、按域派发 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

多数消费方看包级约定就够了；需要周边机制或设计出处时再读下面这些。

- [`src/index.ts`](src/index.ts)——一个实现类加四个函数、一个导出类；整套机制就在一个文件里。
- [`tests/scope.spec.ts`](tests/scope.spec.ts)——十二条行为契约，覆盖级联、派生 context、层回收与事件过滤。
- [`src/types.ts`](src/types.ts)——作用域暴露的两个属性，以及各自的含义。

-----

<a id="model-experience"></a>
## 模型体验

本包没有模型可见影响。

### 模型看到什么

什么也看不到。域只给注册分组，不产生消息、提示词、工具声明或任何请求内容。

### Token 影响

没有。本包不持有提示词文本，也不统计 token。

### KV Cache 影响

没有。域不影响请求前缀或消息顺序。

<a id="known-limitations"></a>
## 已知限制

这些是当前约定本身的约束，不是任务积压。

- **链来自 fiber 树。** 没有换父、摘离或移动域的操作。一个域的祖先就是登记在它 fiber 祖先上的那些域。
- **层以域身份为键。** 用同一个 `key` 创建的两个域是不同的域，各自从空层开始。
- **名称在同一层内唯一。** `insert()` 遇到重名同步抛错，从不覆盖既有条目。
- **注册需要存活的 owner。** `insert()` 通过 `owner.effect()` 写入，因此 owner 已销毁、或目标域已销毁时，会以 Cordis 的 `inactive context` 失败，而不是留下过期条目。
- **销毁是终局。** 域 fiber 销毁后 `scopeOf()` 不再找到该域；在它的 context 上注册会以 `inactive context` 失败。
- **派发过滤只作用于一次调用。** `scopeTarget()` 只在作为 `thisArg` 传入时过滤那一次 `emit`/`parallel`/`serial`/`bail`/`waterfall`；它不隔离服务、effect 或插件。
- **异步工作不被跟踪。** 捕获了 `scope.ctx` 的 promise 在销毁后仍会继续跑，除非它自己检查 fiber 或信号。
- **不认识 agent 与 record。** 本包不感知 agent；每个 agent 一个域只是调用方那边的 `createScope(agent.ctx, key)`。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁。
- `npm test`——`packages/**/tests/*.spec.ts` 下的契约测试。
- 本包没有演示脚本；`tests/scope.spec.ts` 就是可运行的参照。

本包刻意保持薄：如果一个行为既不是 fiber 生命周期、域链、分层解析，也不是派发过滤，它就不属于这里。上面描述的行为以十二条契约测试为准。

</details>
