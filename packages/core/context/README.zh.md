---
description: "`ctx.context` 组装注册表：有序 section 渲染成 system、带 `{{name}}` 插值的变量、工具 schema 来源，以及可以整体替换 `Assembly` 的 hook。"
kind: "package-reference"
---

# @new-harness/context

[English](README.md) | 中文

## 概述

`@new-harness/context` 提供 `ctx.context`：一个 `ContextRegistry`，为一次模型调用组装材料——有序 section 渲染成 `system` 字符串、带 `{{name}}` 插值的变量表、调用方给的历史消息、作为尾部用户消息插入的注入文本、从来源收集的工具 schema，以及一条可以整体替换结果的 hook 链。`assemble()` 只返回一份冻结的 `Assembly`：本包不发送请求、不读写 record、不定义消息类型——历史进来时就已投影好，发送请求、拼接消息与快照归 loop。`agentId` 与 `recordId` 只是透传给来源与 hook 的标识；组装结果只依赖入参与注册表。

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

### 挂载服务并注册材料

`ContextRegistry` 继承 Cordis 的 `Service`，把自己注册为 `ctx.context`，同时也是本包的默认导出。注册绑在服务 fiber 上：每个 `register*` 方法都返回 disposer，只摘掉自己那一条。section、工具 schema 来源与 hook 拒绝重名；变量则按栈叠加，后注册者生效。

```text
import { Context } from 'cordis'
import ContextRegistry from './src/index.ts'

const ctx = new Context()
await ctx.use(ContextRegistry) // provides ctx.context

ctx.context.registerVariable('workspace', '/repo')
ctx.context.registerSection({ name: 'persona', text: 'You work in {{workspace}}.' })
ctx.context.registerToolSchemas({
  name: 'file-tools',
  schemas: () => [{ name: 'read_file', description: 'read a file', parameters: { type: 'object' } }],
})
ctx.context.registerHook({
  name: 'tag',
  apply: (assembly) => ({ ...assembly, system: `${assembly.system}\n\n[tag]` }),
})
```

`registerSection` 接收 `{ name, order?, text }`；`registerToolSchemas` 接收 `{ name, schemas(input) }`，每次组装恰好调用一次 `schemas()`；`registerHook` 接收 `{ name, order?, apply(assembly, input) }`；`registerVariable(name, value)` 只收字符串。

### 组装一步的材料

```text
import { brandString } from '@new-harness/brand'
import type { AgentId } from '@new-harness/agent'
import type { RecordId } from '@new-harness/record'

const assembly = ctx.context.assemble({
  agentId: brandString<AgentId>('agent-1'),  // passed through to sources and hooks
  recordId: brandString<RecordId>('record-1'), // same: this layer never reads the record
  messages,                                    // history already projected by record
  injected: ['workspace note'],                // user messages inserted before the last user message
  tools: [readFileSchema],                     // caller-supplied declarations, merged with sources
  variables: { workspace: '/tmp' },            // this call only; overrides the registered value
})

assembly.system     // 'You work in /tmp.\n\n[tag]'
assembly.sections   // [{ name: 'persona', order: 0, text: 'You work in /tmp.' }]
assembly.messages   // history with the injected user message before the last user message
assembly.tools      // input tools first, then sources in registration order
assembly.variables  // merged table: { workspace: '/tmp' }
```

`messages` 与 `injected` 都可省略，所以在还没有历史时也能 `assemble()`。入参数组会被复制、不复用；返回的 `Assembly`——对象本身、它的数组，以及数组里的每个 section、消息与工具——都冻结了，深度为一层。工具的 `parameters` 对象仍与来源共享。

### 注入内容的位置

注入的字符串会变成 `role: 'user'` 消息。历史最后一条是用户消息时，插在它之前；否则追加到末尾：

```text
history:  [user 'hi', assistant 'hello', user 'question']
injected: ['x', 'y']
messages: [user 'hi', assistant 'hello', user 'x', user 'y', user 'question']

history:  [user 'hi', assistant 'hello']
injected: ['note']
messages: [user 'hi', assistant 'hello', user 'note']
```

这个位置让“当前提问”仍是模型看到的最后一条消息，也让 `system` 前缀在各步之间保持不变。完全没有历史时，注入字符串就是整份消息列表。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节讲本包如何实现上面的行为；可观察的约定已写在[使用本包](#use-this-package)里。

### 设计理念

本包是一个注册表加一个近乎纯函数的方法。`assemble()` 只读注册表与入参：不查服务、不发事件、不读 record。真正昂贵或有状态的事——发送请求、记住历史、做快照——刻意留在外面，所以同一个注册表可以服务 loop、测试或一次性脚本，组装也是同步的。

### 组装流水线

```text
registered variables ─┐
input.variables ──────┴─> merged table
                          ├─> sections: sort by (order, name) ─> interpolate {{name}} ─> system: join '\n\n'
                          ├─> messages: copy history, insert injections before the last user message
                          └─> tools: input.tools, then sources in registration order (duplicate name -> throw)
                                                │
                                                └─> hooks by (order, name): assembly -> assembly
                                                        │
                                                        └─> freeze one level deep
```

各遍互不影响：hook 不改变 section 怎么渲染、工具怎么合并，它只看到组装完成的结果。

### 排序

section 与 hook 共用一条规则：`order` 升序（缺省按 `0`），相同 order 按 `name` 的 code-unit 顺序。`section.order` 会被解析进 `ResolvedSection.order`，消费方看不到 `undefined`。`system` 是各 section 文本用 `\n\n` 连接的结果；空注册表渲染成 `''`，hook 把所有 section 删掉的注册表也一样。

### 插值

`{{name}}` 占位符——允许花括号内侧有空白，所以 `{{ name }}` 与 `{{name}}` 等价——从合并后的变量表替换。名字缺失时抛 `section "<section>" references undefined variable "<name>"`，两侧都点名，不靠栈就能定位坏掉的 section。替换是单遍的：值里若含 `{{other}}`，不会再次展开。

### 工具 schema 合并

先放入参直接给出的 schema，再按来源注册顺序拼接。名字在整体范围内必须唯一：

- `input.tools` 内部重复 → `duplicate tool schema "<name>" in the assemble input`
- 同一来源内部重复 → `duplicate tool schema "<name>" in source "<source>"`
- 两个来源各给一个（或入参与来源冲突）→ `duplicate tool schema "<name>" from sources "<a>" and "<b>"`

来源自己抛错会原样上抛，assemble 不包装。每次组装每个来源恰好调用一次，按注册顺序，收到的是调用方传进来的同一个 `AssemblyInput`。

### hook 与冻结

hook 收到当前 assembly 与入参，必须返回对象——`null`、原始值或 `undefined` 都会抛 `hook "<name>" must return an assembly object`。hook 返回什么就原样交给下一个 hook，直到最后才冻结，所以 hook 可以整体替换 sections、tools、messages、variables 或 `system`。

冻结只复制一层：assembly、`sections`、`tools`、`messages`、`variables`，以及每个元素对象都冻结；来源持有的 `ToolSchema.parameters` 对象不冻结。对冻结字段的修改会失败，这正是“产物是快照而不是构建器”的信号。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `ContextRegistry`：四个注册方法、`assemble()` 及其各遍处理、插值、合并、hook、冻结，以及 `ctx.context` 增强 |
| [`src/types.ts`](src/types.ts) | `AssemblyInput`、`Section`、`ToolSchemaSource`、`AssembleHook`、`ResolvedSection`、`Assembly` |
| [`tests/context.spec.ts`](tests/context.spec.ts) | 十八条行为契约：排序、插值、注入位置、工具合并、hook、disposer、冻结 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

多数消费方看包级约定就够了；需要周边机制或设计出处时再读下面这些。

- [`src/index.ts`](src/index.ts)——整套组装按可读的一遍遍顺序放在一个文件里。
- [`tests/context.spec.ts`](tests/context.spec.ts)——十八条行为契约，包含上面每一条错误消息。
- [`src/types.ts`](src/types.ts)——hook 收到与返回的形状，以及 `Assembly` 的确切字段。

-----

<a id="model-experience"></a>
## 模型体验

本包不产生模型请求；它产生请求所依据的材料。

### 模型看到什么

loop 放进请求的东西都来自 `Assembly`：`system` 成为开头的 system 消息，`messages` 按顺序成为对话，`tools` 成为可用工具声明。注入文本以用户消息的形式可见，历史顺序原样保留。

### Token 影响

这里不统计、不截断、不估算。每次组装，注册的每个 section 都进入 `system`，每个来源都贡献自己的 schema，所以 token 开销随注册表规模与历史长度增长。裁剪或预算归调用方。

### KV Cache 影响

注入插在最后一条用户消息之前而不是末尾，因此同一轮内各步的 `system` 前缀与更早的历史逐字节不变——这是本包唯一与缓存相关的决定。只要 order 与 name 不变，section 顺序就稳定。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

这些是当前约定本身的约束，不是任务积压。

- **没有请求、没有 record、没有消息类型。** `assemble()` 不发送任何东西、不读 record，`LlmMessage` 借自 llm 包。提供方的消息规则（例如 tool-call 配对）不在这里校验，要等 loop 发出请求时由 llm 服务检查。
- **section 只是纯文本。** 没有 markdown 结构、没有标题、除 `\n\n` 外没有分段符，也不能给 section 挂元数据。
- **插值是单遍且只认字符串。** 值里的 `{{name}}` 不会再次展开；变量不能是数字、对象或惰性函数。
- **冻结只一层。** `ToolSchema.parameters` 仍与来源共享，事后可以被绕过 assembly 改动。
- **hook 被完全信任。** 只检查“必须返回对象”；hook 可以删掉 section 或工具、绕开排序，或返回字段形状不对的结果。hook 也在合并之后运行，参与不了排序。
- **没有缓存，也没有增量组装。** 每次调用都重跑所有来源与所有 hook，即使什么都没变。
- **重名是拒绝而不是覆盖。** section、来源与 hook 没有替换/upsert；只有变量按栈叠加。
- **注入文本无类型。** 注入字符串永远是 `role: 'user'`，不能选角色、不能带 name，也不去重。
- **没有 token 记账。** 本包既不统计也不裁剪 `system`、消息或工具 schema。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁。
- `npm test`——`packages/**/tests/*.spec.ts` 下的契约测试。
- 本包没有演示脚本；`tests/context.spec.ts` 就是可运行的参照。

`assemble()` 必须保持同步、无副作用：需要异步读取注册表的改动应放进来源或 hook，而不是组装服务。上面描述的行为以十八条契约测试为准。

</details>
