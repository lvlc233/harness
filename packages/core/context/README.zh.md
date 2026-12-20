---
description: "`ctx.context` 组装稳定的系统说明、动态上下文、历史消息和工具声明。"
kind: "package-reference"
---

# @new-harness/context

[English](README.md) | 中文

## 概述

`@new-harness/context` 提供 `ctx.context`。`assemble()` 返回一份冻结的 `Assembly`，包含系统说明、工具声明、排好顺序的消息及本次实际注入的文本。固定说明写进 `system`，每次请求都要现读的信息由 hook 写入 `draft.dynamic`。调用方传入从 record 派生的历史，loop 负责发送请求和持久化快照。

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
  name: 'clock',
  apply: (draft) => ({ ...draft, dynamic: [...draft.dynamic, new Date().toISOString()] }),
})
```

`registerSection` 接收 `{ name, order?, text }`。`registerToolSchemas` 接收 `{ name, schemas(input) }`，每次组装调用一次 `schemas()`。`registerHook` 接收 `{ name, order?, apply(draft, input) }`。`registerVariable(name, value)` 的参数是字符串。

### 组装一步的材料

```text
import { brandString } from '@new-harness/brand'
import type { AgentId } from '@new-harness/agent'
import type { RecordId } from '@new-harness/record'

const assembly = ctx.context.assemble({
  agentId: brandString<AgentId>('agent-1'),  // passed through to sources and hooks
  recordId: brandString<RecordId>('record-1'), // same: this layer never reads the record
  messages,                                    // history already projected by record
  injected: ['workspace note'],
  tools: [readFileSchema],                     // caller-supplied declarations, merged with sources
  variables: { workspace: '/tmp' },            // this call only; overrides the registered value
})

assembly.system     // 'You work in /tmp.'
assembly.sections   // [{ name: 'persona', order: 0, text: 'You work in /tmp.' }]
assembly.injected   // ['[Harness context]\n<ISO time>', 'workspace note']
assembly.messages   // assembleMessages(messages, assembly.injected)
assembly.tools      // input tools first, then sources in registration order
assembly.variables  // merged table: { workspace: '/tmp' }
```

`messages` 与 `injected` 都可省略，所以在还没有历史时也能 `assemble()`。入参数组会被复制、不复用；返回的 `Assembly`——对象本身、它的数组，以及数组里的每个 section、消息与工具——都冻结了，深度为一层。工具的 `parameters` 对象仍与来源共享。

### 注入内容的位置

hook 按执行顺序把动态片段追加到 `draft.dynamic`。有片段时，组装器用换行连接它们，加上首行 `[Harness context]`，整体作为 `assembly.injected` 的第一项。随后是调用方的 `input.injected`。没有片段就只有调用方注入。

每项是一条 `role: 'user'` 消息。历史末条是用户提问时，注入放在它之前。其余情况追加到末尾，工具调用与结果保持相邻。

```text
history:  [user 'hi', assistant 'hello', user 'question']
injected: ['x', 'y']
messages: [user 'hi', assistant 'hello', user 'x', user 'y', user 'question']

history:  [user 'hi', assistant 'hello']
injected: ['note']
messages: [user 'hi', assistant 'hello', user 'note']
```

`assembleMessages(history, injected)` 供组装与回放共用。历史为空时，结果只有注入消息。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节讲本包如何实现上面的行为；可观察的约定已写在[使用本包](#use-this-package)里。

### 设计理念

`assemble()` 同步运行。来源和 hook 可以读取当时的事实，注册表本身不查 record、不写日志。

### 组装流水线

```text
registered variables ─┐
input.variables ──────┴─> merged table
                          ├─> sections: sort by (order, name) ─> interpolate {{name}} ─> system: join '\n\n'
                          └─> tools: input.tools, then sources in registration order (duplicate name -> throw)
                                                │
                                                └─> hooks by (order, name): draft -> draft
                                                        └─> combine dynamic facts + caller injections
                                                            └─> assembleMessages(history, injected) -> freeze
```

hook 看到已渲染的系统说明和合并后的工具声明，历史仍在 `input.messages`。组装器在全部 hook 返回后统一排列消息。

### 排序

section 与 hook 都按 `order` 升序排列，缺省值为 `0`。相同 order 按 `name` 的 code-unit 顺序排列。初始 `system` 用 `\n\n` 连接各 section 文本，无 section 时为空字符串。

### 插值

`{{name}}` 占位符——允许花括号内侧有空白，所以 `{{ name }}` 与 `{{name}}` 等价——从合并后的变量表替换。名字缺失时抛 `section "<section>" references undefined variable "<name>"`，两侧都点名，不靠栈就能定位坏掉的 section。替换是单遍的：值里若含 `{{other}}`，不会再次展开。

### 工具 schema 合并

先放入参直接给出的 schema，再按来源注册顺序拼接。名字在整体范围内必须唯一：

- `input.tools` 内部重复 → `duplicate tool schema "<name>" in the assemble input`
- 同一来源内部重复 → `duplicate tool schema "<name>" in source "<source>"`
- 两个来源各给一个（或入参与来源冲突）→ `duplicate tool schema "<name>" from sources "<a>" and "<b>"`

来源自己抛错会原样上抛，assemble 不包装。每次组装每个来源恰好调用一次，按注册顺序，收到的是调用方传进来的同一个 `AssemblyInput`。

### hook 与冻结

每个 hook 接收当前 `AssemblyDraft` 和原始 `AssemblyInput`。返回的草稿直接交给下一个 hook。返回 `null`、原始值或 `undefined` 会抛出 `hook "<name>" must return an assembly object`。hook 抛错时组装直接失败。

最终 `Assembly` 包含 `injected`，草稿字段 `dynamic` 不进入产物。组装器冻结产物、变量表、数组及其元素对象。`ToolSchema.parameters` 仍与来源共享。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `ContextRegistry` 提供注册与组装，`assembleMessages()` 决定消息顺序 |
| [`src/types.ts`](src/types.ts) | `AssemblyInput`、`Section`、`ToolSchemaSource`、`AssembleHook`、`AssemblyDraft`、`ResolvedSection`、`Assembly` |
| [`tests/context.spec.ts`](tests/context.spec.ts) | 排序、插值、动态注入、工具合并、hook、disposer、冻结 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

多数消费方看包级约定就够了；需要周边机制或设计出处时再读下面这些。

- [`src/index.ts`](src/index.ts)——整套组装按可读的一遍遍顺序放在一个文件里。
- [`tests/context.spec.ts`](tests/context.spec.ts) 覆盖动态片段合并、注入顺序和失败语义。
- [`src/types.ts`](src/types.ts)——hook 收到与返回的形状，以及 `Assembly` 的确切字段。

-----

<a id="model-experience"></a>
## 模型体验

本包不产生模型请求；它产生请求所依据的材料。

### 模型看到什么

loop 把 `assembly.system` 与模式提示词拼成首条系统消息，按 `assembly.messages` 的顺序发送对话，声明 `assembly.tools` 中的工具。动态信息只对当前请求可见，loop 把 `assembly.injected` 写进请求快照。

### Token 影响

这里不统计、不截断、不估算。每次组装，注册的每个 section 都进入 `system`，每个来源都贡献自己的 schema，所以 token 开销随注册表规模与历史长度增长。裁剪或预算归调用方。

### KV Cache 影响

当前时间与实时状态可以逐次变化，`dynamic` 将变化限制在注入位置。实际可复用的前缀还受系统说明、工具声明和历史改写影响。服务商决定缓存命中。

<a id="known-limitations"></a>
## 已知限制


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

`assemble()` 与 hook 都同步返回。回放只读快照中的注入，不会执行 hook。

</details>
