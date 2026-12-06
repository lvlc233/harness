---
description: "`ctx.tools` 注册表与有界并发执行器：按域分层的 `declare()`、`schemas()`、`execute()`，未知工具、坏 JSON、抛错与 `isError` 结果都落成单条调用的状态，而不是整批失败。"
kind: "package-reference"
---

# @new-harness/tools

[English](README.md) | 中文

## 概述

`@new-harness/tools` 提供 `ctx.tools`：一个声明工具、并执行模型给出的一批调用的 `ToolRegistry`。一条声明包含名字、说明、模型看到的 JSON Schema 参数，以及 `execute(input, context)` 函数。`execute(calls, options)` 用有界 worker 池跑这些调用——默认同时十条——按输入顺序为每条调用返回一条结果，各带 `callId`、`name`、`content`、`isError` 与可选的 `blocks`（文本或已存在的图片引用）。单条调用失败从不拒绝整批：未知工具、参数无法解析、工具抛错，或工具返回 `isError: true`，都变成那一条的错误结果。有三种情况会拒绝 `execute()`：选项不合法、取消信号让后续调用不再被调度，以及 `onStart` 回调抛错。工具按层存放：一个全局层，加上 `@new-harness/scope` 里每个 `Scope` 一层。声明落在 `DeclareOptions.scope` 指定的层；省略时落在调用该方法所用的 context 所属的层；调用方不在任何域里就落进全局层。`schemas(filter, scope)` 与 `execute(calls, { scope })` 沿域链解析，重名时近层生效；省略 `scope` 表示调用方所在的域。`restrict(scope, { allow, deny })` 收紧某个域及其后代能看到的工具。声明还可以标成 `deferred`，让它默认不进 `schemas()`，直到 `activate(name)` 放出；激活是注册表级、栈式的。本包仍然不认识 agent、record 或 loop。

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

### 挂载服务并声明工具

`ToolRegistry` 继承 Cordis 的 `Service`，把自己注册为 `ctx.tools`，同时也是本包的默认导出。`declare()` 把声明的浅冻结副本存进目标层，拒绝该层内的重名，并返回一个归属调用方 fiber 的 disposer。

```text
import { Context } from 'cordis'
import ToolRegistry from './src/index.ts'

const ctx = new Context()
await ctx.use(ToolRegistry) // provides ctx.tools

ctx.tools.declare({
  name: 'read_file',
  description: 'read a text file',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  execute(input) {
    return { content: `read:${(input as { path: string }).path}` }
  },
})
```

`execute()` 可以返回结果，也可以返回结果的 promise。它的第二个参数带着 `signal`：工具可以监听这个 `AbortSignal`；调用方没给信号时，每条调用收到的是一个永不 abort 的新信号。

### 声明到某个域

`Scope` 是 `@new-harness/scope` 里的 `{ key, ctx }`：身份是它所属的 fiber，`key` 只是日志与错误信息里的标签。

```text
import { createScope } from '@new-harness/scope'

const agentScope = createScope(ctx, 'agent-1')

ctx.tools.declare({
  name: 'read_file',
  description: 'read a text file',
  parameters: { type: 'object' },
  execute() {
    return { content: 'global' }
  },
}) // 全局层

ctx.tools.declare({
  name: 'read_file',
  description: 'read a text file inside agent-1',
  parameters: { type: 'object' },
  execute() {
    return { content: 'agent-1' }
  },
}, { scope: agentScope }) // 在 agent-1 里覆盖全局同名工具

ctx.tools.schemas()                      // ['read_file'] —— 全局那条
ctx.tools.schemas(undefined, agentScope) // ['read_file'] —— agent-1 那条
await ctx.tools.execute([{ callId: 'c1', name: 'read_file', arguments: '{}' }], { scope: agentScope })
```

解析从最近的层往外走，都没有再落回全局层；`schemas()` 先合并远的层，所以近层在重名时胜出。省略 `scope` 时，域取自调用该方法所用的 context——在某个域里调 `ctx.tools`，就作用在那个域上：

```text
await agentScope.ctx.inject(['tools'], (scoped) => {
  scoped.tools.declare({
    name: 'scoped_only',
    description: 'only inside agent-1',
    parameters: { type: 'object' },
    execute() {
      return { content: 'ok' }
    },
  }) // 落进 agent-1 层
  scoped.tools.schemas() // 全局 + agent-1
})
```

声明归声明它的 context：声明的寿命以声明方 fiber 为界，所以释放那个 fiber 会撤掉工具，即使域还活着。域销毁则整层消失，同名工具重新解析到全局层。

`restrict(scope, restriction)` 收紧该域及其后代的可见性，不碰声明本身：

```text
const remove = ctx.tools.restrict(agentScope, { allow: ['read_file'] }) // 其余名字全部去掉
const dropShell = ctx.tools.restrict(agentScope, { deny: ['shell'] })   // 再额外去掉 shell
remove()     // 规则是挂在调用方 fiber 上的 effect；释放它也会一并撤掉
dropShell()
```

`allow` 与 `deny` 都不给时抛 `restrict() needs allow and/or deny`。`restrict()` 同时在 `schemas()` 与 `execute()` 上生效：被拒绝的名字不出现在 schema 表面，指名它的调用返回 `tool "<name>" is not available in this scope`。

### 执行一批调用

`execute()` 返回 `{ results }`，每条调用一条，与输入对齐：

```text
const execution = await ctx.tools.execute([
  { callId: 'c1', name: 'read_file', arguments: '{"path":"README.md"}' },
  { callId: 'c2', name: 'missing', arguments: '{}' },
])

execution.results // same order as the calls:
// [ { callId: 'c1', name: 'read_file', content: 'read:README.md', isError: false },
//   { callId: 'c2', name: 'missing', content: 'unknown tool "missing"', isError: true } ]
```

`arguments` 是模型产出的 JSON 字符串；空串按 `{}` 解析。假设还有第三条调用的工具抛错：它会变成 `{ content: 'tool "boom" failed: kaboom', isError: true }`，其他调用不受影响。

### 延迟一个工具，直到它被激活

```text
ctx.tools.declare({
  name: 'search_docs',
  description: 'search the docs',
  parameters: { type: 'object' },
  execute() {
    return { content: '…' }
  },
}, { deferred: true })

ctx.tools.schemas()        // [] — 已声明为 deferred，但还没激活
ctx.tools.listDeferred()   // ['search_docs']

const release = ctx.tools.activate('search_docs')
ctx.tools.schemas()        // [{ name: 'search_docs', description: 'search the docs', parameters: … }]
release()                  // 又隐藏起来
```

`deferred` 只影响 `schemas()`，从不影响 `execute()`：指名一个 deferred 工具的调用照常执行。激活是注册表级的：一次 `activate()` 让该名字对每个 scope 的 `schemas()` 都可见，没有按会话或按 agent 的激活。每次 `activate()` 压一层，返回的 disposer 只撤自己那层，所以激活两次就需要两个 disposer 才能重新隐藏；对同一个 disposer 重复调用是空操作。这一层是挂在调用方 fiber 上的 effect，因此释放该 fiber（例如子 context）会自动撤掉它，不影响别处注册的层。`listDeferred()` 按声明顺序列出已声明但未激活的 deferred 名字。对从未声明过的名字调用 `activate()` 会抛 `unknown tool "<name>"`。`restrict()` 仍然叠在上面：某个 scope 拒绝的已激活工具，在那个 scope 里依旧不可见。

### 限制并发与取消

```text
const controller = new AbortController()
const pending = ctx.tools.execute(calls, {
  signal: controller.signal,
  maxParallelToolCalls: 4, // default 10
})

controller.abort() // pending rejects; calls already running decide for themselves
```

abort 让池不再启动后续调用，并以拒绝结束挂起的 `execute()`。已经在跑的工具不会被注册表打断——它只在 `context.signal` 上看到同一个信号，想停下来的工具必须自己监听。`maxParallelToolCalls` 必须是正整数，其他值在第一条调用开跑之前就抛错。
### 观察一次调用开始

```text
await ctx.tools.execute(calls, {
  onStart: (call) => {
    // call: { callId, name, arguments } —— 这条调用即将执行
  },
})
```

`onStart` 在参数解析之后、scope 判定之后、所有 guard 都通过之后，紧挨着 `tool.execute()` 之前运行，返回值会被 await。未知工具、参数不是合法 JSON、被 guard 拦下的调用都不会触发它——这些调用本来就不执行。`onStart` 抛错（或拒绝）会让整批失败且不执行该调用；loop 用它把 `tool/call` 记录在工具正文运行之前落盘。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节讲本包如何实现上面的行为；可观察的约定已写在[使用本包](#use-this-package)里。

### 设计理念

注册表拥有声明与调度，不拥有工作本身。工具就是一个普通函数加元数据，所以注册表可以完全不碰权限、沙箱、传输与结果格式：它解析参数、调用函数、记下文本。这让执行器小到可以完整推演，也把每项策略留在工具自己手里。

### 调度与顺序

`execute()` 算出 `workers = min(maxParallelToolCalls, calls.length)`，启动同样多的循环共用一个递增下标。每个 worker 取下一个下标、跑那条调用、把结果写进 `results[index]`，再取下一个；数组因此是按位置的，完成顺序不会渗进输出。`maxParallelToolCalls: 1` 时整批严格串行；调用列表为空时不启动 worker，结果是 `{ results: [] }`。

### 错误分类

```text
unknown tool "<name>"                          -> isError, the batch continues
invalid JSON arguments for tool "<name>": ...  -> isError, the batch continues
tool "<name>" failed: <message>                -> isError, the batch continues
tool returned { isError: true }                -> isError, the batch continues
signal aborted while scheduling                -> execute() rejects
onStart throws                                 -> execute() rejects, that call never runs
maxParallelToolCalls not a positive integer    -> throws before any call runs
```

`execute()` 只有两条抛出路径：worker 在调度下一条调用之前的 abort 检查（信号有 reason 就抛 `signal.reason`，否则抛 `new Error('tool execution aborted')`），以及 `onStart` 抛错。工具自身的拒绝、JSON 解析失败与工具名缺失都只是普通数据。

### 取消

`signal` 到达两个地方：调度器每条调用前的检查，以及每个工具里的 `context.signal`。因此 abort 有两个相互独立的效果——池不再分发新工作，监听信号的工具可以停掉自己的活并拒绝，注册表再把那记成该调用的 `isError` 结果。工具若无视信号，结果仍会被算出来，但整批已经拒绝，调用方拿不到。

### 域层

声明存在 `@new-harness/scope` 的 `ScopedLayers<ToolDefinition>` 里：一张全局表，加一张 `Map<Scope, Map<name, tool>>`。`insert(scope, owner, name, value)` 把条目写进目标层，并作为 effect 挂在 `owner` 上，所以那个 context 的 fiber 一死条目就消失；`get(scope, name)` 与 `entries(scope)` 沿 `chainOf(scope)` 从最近的域往外查，都没有再落回全局层，`entries()` 先合并远的层，近层在重名时胜出。每个方法都把域解析成 `options.scope ?? scopeOf(this.ctx)`：可追溯 service 方法里的 `this.ctx` 就是调用该方法所用的 context，所以通过某个域的 context 调用就作用在该域上，从任何域之外调用就作用在全局层。

可见性规则单独存在 `Map<Scope, ToolRestriction[]>` 里，而不是混进层里，这样限制不会冒充成工具。`allows()` 应用链上每个域的限制：任何一层拒绝某个名字，整棵子树就都拒绝，近层不能解除远层的限制。两张表都会在域销毁时自行收尾——层删掉自己那张表，`restrict()` 把限制列表的删除挂在 `scope.ctx` 上——所以死掉的域不会留下强引用。重名只在层内判定，所以域层可以覆盖全局的同名工具。

### 声明与 schema

`declare()` 在目标层内用 `tool "<name>" is already declared in the global layer` 或 `tool "<name>" is already declared in scope "<key>"` 拒绝重名，存下 `Object.freeze({ ...definition })`，并以**调用方** context 作为 owner 交给 `ScopedLayers.insert()`。返回的 disposer 只删自己那一条，所以被释放后重新声明的同名工具不会被旧 disposer 删掉。`schemas()` 按声明顺序返回冻结数组，元素是冻结的 `{ name, description, parameters }`；`parameters` 原样透传，本包既不校验也不解析它。

### 延迟工具

`declare(..., { deferred: true })` 把该名字记进一张注册表级的表，按名字索引、按首次声明排序，而声明本身仍留在它自己的域层。`schemas()` 让每条合并后的条目都过一遍这张表：只要有任意一条声明标了 deferred，该名字在激活深度为正之前都不可见。`activate()` 给同名计数器加一，并返回一个幂等的、把计数减一的 disposer，所以激活两次之后需要两个 disposer 才能重新隐藏。计数器刻意做成注册表级——注册表没有「会话」这个概念——并在该名字最后一条声明被释放时连同 deferred 标记一起清掉。执行路径从不看这张表，因此 `execute()`、它的错误路径与 `restrict()` 语义都不变。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `ToolRegistry`：`declare()`、`schemas()`、worker 池版 `execute()`、域解析、限制、错误归一化，以及 `ctx.tools` 增强 |
| [`src/types.ts`](src/types.ts) | `ToolDefinition`、`ToolResult`、`ToolResultBlock`、`ToolExecutionContext`、`ToolCallResult`、`DeclareOptions`、`ExecuteOptions`、`ToolExecution` |
| [`tests/tools.spec.ts`](tests/tools.spec.ts) | 行为契约：声明、schema 表面、顺序、错误路径、并发上限、abort、域层、限制、guard 与 deferred 激活 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

多数消费方看包级约定就够了；需要周边机制或设计出处时再读下面这些。

- [`src/index.ts`](src/index.ts)——声明、域层、限制、worker 池与错误映射。
- [`tests/tools.spec.ts`](tests/tools.spec.ts)——行为契约，包含上面每一条错误字符串。
- [`src/types.ts`](src/types.ts)——工具可以返回什么，执行结果又带回什么给调用方。

-----

<a id="model-experience"></a>
## 模型体验

本包塑造工具调用的两端，但从不调用模型。

### 模型看到什么

`schemas()` 就是请求里声明的工具：名字、说明与参数，按声明顺序，按执行所在的域解析——同一个注册表因此可以对两个 agent 声明出不同的工具面。模型给出调用之后，写回的工具结果就是 `content` 与 `isError`——错误文本是刻意对模型可见的，让模型自己纠正，而不是整轮失败。工具还可以返回 `blocks`：`{ type: 'text' }` 块与/或 `{ type: 'image', attachment }` 块，后者引用的图片必须已经存在于 `ctx.attachments`。注册表在块进入 record 之前校验形状（缺失或畸形的引用会变成该调用的失败结果），但它从不自己存储或读取图片字节。

### Token 影响

这里不统计、不截断、不格式化。每次调用每个 schema 都在请求里，每条结果的 `content` 有多长就多长；限制它的长度归调用方或某个 context section。图片块带的是引用而不是字节，所以在 loop/适配器决定怎么表示它之前，它本身不增加提示词 token。

### KV Cache 影响

本身没有。工具声明是请求前缀的一部分，稳定的声明顺序与稳定的 schema 让这段前缀保持稳定；增删一个工具就会改变前缀。每个域解析出自己的合并结果，所以层不同的两个域会声明出不同的前缀。

<a id="known-limitations"></a>
## 已知限制

这些是当前约定本身的约束，不是任务积压。

- **不校验参数。** 只跑 `JSON.parse`，`parameters` 从不与解析出的入参比对。需要 schema 校验的工具得自己在 `execute()` 里查并返回 `isError`。
- **结果只有文本与图片引用。** `ToolResult` 有 `content`、`isError`，以及可选的 `blocks` 数组（文本块或图片引用块）。没有结构化载荷、内联图片字节或流式结果；想返回图片的工具必须先用 `ctx.attachments` 把图片存好。
- **没有单工具超时或重试。** 挂住的工具会一直占着 worker 槽位直到结算；注册表不加截止时间，也没有重试策略。
- **abort 不会自己取消工具。** 注册表只转发信号并停止调度；无视 `context.signal` 的工具在整批拒绝之后还会继续跑。
- **域解析跟随调用方 context。** `declare()`、`schemas()`、`execute()` 用显式给的 `scope`，或用调用它所用 context 的域；那个 context 不在任何域里时落回全局层。域外的调用方永远看不到别的域的层，同一个域内部也没有按轮次的过滤。
- **并发上限是全局的。** `maxParallelToolCalls` 作用于整批而不是单个工具，多次 `execute()` 之间也没有限速或排队。
- **可见性能按域收紧。** `restrict(scope, …)` 收紧某个域及其后代能看到的工具，域层还能覆盖全局同名工具。没有按轮次的过滤，除 allow/deny 名字表之外也没有按工具的权限模型。
- **激活是注册表级的。** 一个 deferred 工具对整个注册表要么隐藏要么可见：一次 `activate()` 会作用到每个域的 `schemas()`，没有按会话、按 agent 或按轮次的激活。需要隔离激活的调用方应把工具分到不同注册表里，用名字区分。
- **deferred 没有产品级声明/激活入口。** 只有注册表 API 暴露 `deferred` 与 `activate()`；harness 里还没有哪一层会声明 deferred 工具或替模型切换激活，想要这两件事的调用方只能自己调 `declare(..., { deferred: true })` 与 `activate()`。
- **deferred 是名字的属性，不是 scope 的。** deferred 标记与激活栈都按名字记，所以任意一层把某个名字标成 deferred，该名字在所有地方都默认隐藏，直到激活；不同层里同名声明共享同一个激活计数。一个层里标 deferred、另一个层里同名却是 immediate 时，这个名字会整体隐藏到激活为止。释放某个名字的最后一条声明会一并清掉它的激活状态。
- **没有权限与沙箱。** 注册表执行任何被声明的工具；安全是声明方插件的责任。
- **不截断结果。** 长工具输出会完整返回，除非上游有人裁剪，否则会一路进到模型。
- **重名按层拒绝而不是替换。** 在同一层重新声明必须先释放旧声明；换一层可以用同名声明覆盖它。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁。
- `npm test`——`packages/**/tests/*.spec.ts` 下的契约测试。
- 本包没有演示脚本；`tests/tools.spec.ts` 就是可运行的参照。

执行器必须保持通用：需要加传输、权限模型或 schema 校验器的改动，属于工具本身或更上层，而不是 `ToolRegistry`。上面描述的行为以契约测试为准。

</details>
