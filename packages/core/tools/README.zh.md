---
description: "`ctx.tools` 注册表与有界并发执行器：`declare()`、`schemas()`、`execute()`，未知工具、坏 JSON、抛错与 `isError` 结果都落成单条调用的状态，而不是整批失败。"
kind: "package-reference"
---

# @new-harness/tools

[English](README.md) | 中文

## 概述

`@new-harness/tools` 提供 `ctx.tools`：一个声明工具、并执行模型给出的一批调用的 `ToolRegistry`。一条声明包含名字、说明、模型看到的 JSON Schema 参数，以及 `execute(input, context)` 函数。`execute(calls, options)` 用有界 worker 池跑这些调用——默认同时十条——按输入顺序为每条调用返回一条结果，各带 `callId`、`name`、`content`、`isError` 与可选的 `blocks`（文本或已存在的图片引用）。单条调用失败从不拒绝整批：未知工具、参数无法解析、工具抛错，或工具返回 `isError: true`，都变成那一条的错误结果。有三种情况会拒绝 `execute()`：选项不合法、取消信号让后续调用不再被调度，以及 `onStart` 回调抛错。某个 scope 还可以用 `restrict({ allow, deny })` 为自己限制全局工具；`scopes` 可以是链，离得最近的层生效。声明可以带可选的 `scope` key：`schemas(filter, scope)` 与 `execute(calls, { scope })` 把全局层与该 scope 层合并，重名时 scope 层生效。声明还可以标成 `deferred`，让它默认不进 `schemas()`，直到 `activate(name)` 放出；激活是注册表级、栈式的。loop 把 agent id 当作 scope；本包仍然不认识 agent、record 或 loop。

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

`ToolRegistry` 继承 Cordis 的 `Service`，把自己注册为 `ctx.tools`，同时也是本包的默认导出。`declare()` 存一份浅冻结的声明副本，拒绝重名，并返回一个注册在服务 fiber 上的 disposer。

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

### 声明与 schema

`declare()` 用 `tool "<name>" is already declared` 拒绝重名，存下 `Object.freeze({ ...definition })`，并把移除动作注册成 `ctx.tools` 所在 context 上的 effect。返回的 disposer 只删自己那一条，所以被释放后重新声明的同名工具不会被旧 disposer 删掉。`schemas()` 按声明顺序返回冻结数组，元素是冻结的 `{ name, description, parameters }`；`parameters` 原样透传，本包既不校验也不解析它。

### 延迟工具

`declare(..., { deferred: true })` 把该名字记进一张注册表级的表，按名字索引、按首次声明排序，而声明本身仍留在它自己的 scope 层。`schemas()` 让每条合并后的条目都过一遍这张表：只要有任意一条声明标了 deferred，该名字在激活深度为正之前都不可见。`activate()` 给同名计数器加一，并返回一个幂等的、把计数减一的 disposer，所以激活两次之后需要两个 disposer 才能重新隐藏。计数器刻意做成注册表级——注册表没有「会话」这个概念——并在该名字最后一条声明被释放时连同 deferred 标记一起清掉。执行路径从不看这张表，因此 `execute()`、它的错误路径与 `restrict()` 语义都不变。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `ToolRegistry`：`declare()`、`schemas()`、worker 池版 `execute()`、错误归一化，以及 `ctx.tools` 增强 |
| [`src/types.ts`](src/types.ts) | `ToolDefinition`、`ToolResult`、`ToolResultBlock`、`ToolExecutionContext`、`ToolCallResult`、`DeclareOptions`、`ExecuteOptions`、`ToolExecution` |
| [`tests/tools.spec.ts`](tests/tools.spec.ts) | 行为契约：声明、schema 表面、顺序、错误路径、并发上限、abort、onStart、scope、guard 与 deferred 激活 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

多数消费方看包级约定就够了；需要周边机制或设计出处时再读下面这些。

- [`src/index.ts`](src/index.ts)——声明、worker 池与错误映射。
- [`tests/tools.spec.ts`](tests/tools.spec.ts)——行为契约，包含上面每一条错误字符串。
- [`src/types.ts`](src/types.ts)——工具可以返回什么，执行结果又带回什么给调用方。

-----

<a id="model-experience"></a>
## 模型体验

本包塑造工具调用的两端，但从不调用模型。

### 模型看到什么

`schemas()` 就是请求里声明的工具：名字、说明与参数，按声明顺序。模型给出调用之后，写回的工具结果就是 `content` 与 `isError`——错误文本是刻意对模型可见的，让模型自己纠正，而不是整轮失败。工具还可以返回 `blocks`：`{ type: 'text' }` 块与/或 `{ type: 'image', attachment }` 块，后者引用的图片必须已经存在于 `ctx.attachments`。注册表在块进入 record 之前校验形状（缺失或畸形的引用会变成该调用的失败结果），但它从不自己存储或读取图片字节。

### Token 影响

这里不统计、不截断、不格式化。每次调用每个 schema 都在请求里，每条结果的 `content` 有多长就多长；限制它的长度归调用方或某个 context section。图片块带的是引用而不是字节，所以在 loop/适配器决定怎么表示它之前，它本身不增加提示词 token。

### KV Cache 影响

本身没有。工具声明是请求前缀的一部分，稳定的声明顺序与稳定的 schema 让这段前缀保持稳定；增删一个工具就会改变前缀。

<a id="known-limitations"></a>
## 已知限制

这些是当前约定本身的约束，不是任务积压。

- **不校验参数。** 只跑 `JSON.parse`，`parameters` 从不与解析出的入参比对。需要 schema 校验的工具得自己在 `execute()` 里查并返回 `isError`。
- **结果只有文本与图片引用。** `ToolResult` 有 `content`、`isError`，以及可选的 `blocks` 数组（文本块或图片引用块）。没有结构化载荷、内联图片字节或流式结果；想返回图片的工具必须先用 `ctx.attachments` 把图片存好。
- **没有单工具超时或重试。** 挂住的工具会一直占着 worker 槽位直到结算；注册表不加截止时间，也没有重试策略。
- **abort 不会自己取消工具。** 注册表只转发信号并停止调度；无视 `context.signal` 的工具在整批拒绝之后还会继续跑。
- **scoped 工具是显式的。** 声明可以带 `scope`；`@new-harness/plugin` 的 `api.declareTool(agent, definition)` 会自动绑定调用方 agent，其它调用方必须自己传 scope key——注册表不会从 Cordis 子 context 推断。
- **并发上限是全局的。** `maxParallelToolCalls` 作用于整批而不是单个工具，多次 `execute()` 之间也没有限速或排队。
- **声明对注册表全局可见，但可见性能按 scope 过滤。** `restrict(scope, …)` 与 `ScopedTools` 让不同 agent scope 看到不同的工具面；没有按轮次的过滤。
- **激活是注册表级的。** 一个 deferred 工具对整个注册表要么隐藏要么可见：一次 `activate()` 会作用到每个 scope 的 `schemas()`，没有按会话、按 agent 或按轮次的激活。需要隔离激活的调用方应把工具分到不同注册表里，用名字区分。
- **deferred 没有产品级声明/激活入口。** 只有注册表 API 暴露 `deferred` 与 `activate()`；harness 里还没有哪一层会声明 deferred 工具或替模型切换激活，想要这两件事的调用方只能自己调 `declare(..., { deferred: true })` 与 `activate()`。
- **deferred 是名字的属性，不是 scope 的。** deferred 标记与激活栈都按名字记，所以任意一层把某个名字标成 deferred，该名字在所有地方都默认隐藏，直到激活；不同 scope 里同名声明共享同一个激活计数。一个 scope 里标 deferred、另一个 scope 里同名却是 immediate 时，这个名字会整体隐藏到激活为止。释放某个名字的最后一条声明会一并清掉它的激活状态。
- **没有权限与沙箱。** 注册表执行任何被声明的工具；安全是声明方插件的责任。
- **不截断结果。** 长工具输出会完整返回，除非上游有人裁剪，否则会一路进到模型。
- **重名是拒绝而不是替换。** 重新声明必须先释放旧声明。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁。
- `npm test`——`packages/**/tests/*.spec.ts` 下的契约测试。
- 本包没有演示脚本；`tests/tools.spec.ts` 就是可运行的参照。

执行器必须保持通用：需要加传输、权限模型或 schema 校验器的改动，属于工具本身或更上层，而不是 `ToolRegistry`。上面描述的行为以契约测试为准。

</details>
