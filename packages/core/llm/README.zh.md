---
description: "`ctx.llm` 背后的 `LlmRegistry` 服务：按 route 注册 provider、最小请求校验、深度冻结的请求、原样透传的流、回复聚合，以及三个 `LLM_*` 错误码。"
kind: "package-reference"
---

# @new-harness/llm

[English](README.md) | 中文

## 概述

`@new-harness/llm` 提供 `ctx.llm`：一个 `LlmRegistry` 服务，拥有 provider 注册表，按最小契约校验 `ChatRequest`，把请求深拷贝并冻结，按 `route.provider` 构建 provider，然后要么原样转发该 provider 的 `StreamEvent` 流，要么把它聚合成一条 `ChatReply`。本包不持有任何模型连接，也不发 HTTP：provider 由外部注册，连接细节留在它们自己的闭包里。loop、工具执行器或 UI 需要一种不绑定提供方的模型调用方式时，挂载它。挂载服务不会启动任何东西；在注册 provider 之前，`stream()` 抛 `LLM_NO_PROVIDER`，`call()` 以它拒绝。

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

### 挂载服务并注册 provider

`LlmRegistry` 继承 Cordis 的 `Service`，把自己注册为 `ctx.llm`，同时也是本包的默认导出。provider 就是带一个 `stream(request, signal?)` 方法、返回 `StreamEvent` 异步迭代器的对象；工厂每次调用构建一个。

```text
import { Context } from 'cordis'
import LlmRegistry from './src/index.ts'
import type { LlmProvider } from './src/index.ts'

const ctx = new Context()
await ctx.use(LlmRegistry) // provides ctx.llm

const off = ctx.llm.register('stub', (route): LlmProvider => ({
  async *stream(request, signal) {
    yield { type: 'text-delta', text: 'hi' }
    yield { type: 'done', finishReason: 'stop' }
  },
}))
```

### 调用一次并拿到回复

```text
const reply = await ctx.llm.call({
  route: { provider: 'stub', model: 'stub-1' },
  messages: [{ role: 'user', content: 'hello' }],
  maxTokens: 64,
  temperature: 0.2,
})
// { text: 'hi', toolCalls: [], finishReason: 'stop' }
```

### 流式转发事件

```text
const controller = new AbortController()
for await (const event of ctx.llm.stream(request, { signal: controller.signal })) {
  if (event.type === 'text-delta') process.stdout.write(event.text)
  else if (event.type === 'tool-call') console.log(event.callId, event.name, event.arguments)
  else console.log(event.finishReason, event.usage)
}
```

`stream()` 按 provider 吐出事件的节奏原样转发，顺序不变、对象不变；`call()` 是同一条流聚合出来的。取消信号原样转交给 provider，注册表自己不中止任何东西。

### 注册表校验什么

校验在调用时同步发生，并且总是先于 provider 查找。它只拦调用方的笔误：

- `route.provider` 与 `route.model` 去掉首尾空白后必须非空。
- `messages` 必须是非空数组。
- `role: 'tool'` 消息必须带非空的 `toolCallId`。
- `toolCalls` 只能出现在 `assistant` 消息上，必须是数组，每项要有非空 `callId`、非空 `name` 与字符串 `arguments`。
- 给出 `maxTokens` 时，它必须是正整数。
- 给出 `temperature` 时，它必须是 `[0, 2]` 内的有限数。

别的都不查。模型名、上下文长度、工具声明，以及 `arguments` 里的 JSON，都是 provider 的事，原样透传。

### 注册规则

- 工厂按 `ProviderId` 注册；同一个 provider 最后注册的生效，`has(route)` 只看 `route.provider`，从不看 `route.model`。
- 返回的 disposer 只摘掉它装的那次注册。注销一个已被覆盖的注册什么也不改变，重复调用是空操作。
- 注册走 `ctx.effect()`，所以在子 fiber 上做的注册会随该 fiber 拆除而消失。
- 工厂每次 `stream()`/`call()` 调一次，收到冻结的 `ModelRoute`，可以把连接状态关在闭包里。同一 provider 下换模型不需要重新注册。

### 回复与失败

`call()` 把每个 `text-delta` 按到达顺序拼进 `text`，按到达顺序收集 `tool-call`，并从唯一的 `done` 事件取 `finishReason` 与可选的 `usage`。没有 `done` 就结束的流以 `LLM_PROVIDER_FAILED` 拒绝。provider 的错误——工厂抛的或迭代中抛的——变成 `LLM_PROVIDER_FAILED` 并附上原文；失败之前已经吐出的事件已经交付，不会重放。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节讲本包如何实现上面的行为；可观察的约定已写在[使用本包](#use-this-package)里。

### 设计理念

本包是注册表加一个调度器，不是客户端。`LlmRegistry` 持有一张 `ProviderId` 到工厂的表和三个操作：注册、查找、转发。provider 契约只有一个方法，所以适配器可以二十行，也可以包一层厂商 SDK，本包永远不需要知道是哪一种。两个决定让接缝保持窄：请求离开注册表之前先被拷贝并冻结；每个失败都被归一成三个错误码之一，调用方不必按提供方分支。

### 请求路径

```text
stream(request, { signal }):
  assertValidRequest(request)                    -> throw LLM_INVALID_REQUEST
  frozen = freezeData(copyData(request))
  provider = registrations[route.provider].factory(frozen.route)
                                                 -> throw LLM_NO_PROVIDER
                                                 -> wrap factory errors as LLM_PROVIDER_FAILED
  return forward(provider, frozen, signal)       -> wrap iteration errors as LLM_PROVIDER_FAILED
```

校验先跑，所以即使没有注册 provider，格式错误的请求也报 `LLM_INVALID_REQUEST`。`stream()` 在自己的函数体里完成校验与工厂调用，因此这两种失败都是同步抛出，而不是等到第一次迭代。

### 拷贝与冻结

`copyData()` 递归重建数组与普通对象值；遇到 `Date`、`Map`、`Set`、`Buffer` 或类实例时，直接以 `LLM_INVALID_REQUEST` 拒绝并指出到达它的路径，而不是把它压成 `{}`。`freezeData()` 随后自上而下冻结它到达的每个对象。于是 provider 收到一个改不动的结构，与调用方的对象不共享任何东西：给 `request.messages[0].content` 赋值会抛错，而调用方的数组无论如何都不受影响。代价是每次调用多一份请求拷贝，这是故意的——provider 不能改写调用方以为自己发出去的东西。

### 聚合

```text
call(request, { signal }):
  parts = [], toolCalls = [], finishReason = undefined, usage = undefined
  for await (event of stream(request, { signal })):
    'text-delta' -> parts.push(event.text)
    'tool-call'  -> toolCalls.push({ callId, name, arguments })
    'done'       -> finishReason = event.finishReason; usage = event.usage
  if finishReason === undefined: throw LLM_PROVIDER_FAILED
  return { text: parts.join(''), toolCalls, finishReason, usage? }
```

`call()` 自己不额外校验，也从不重试；它就是 `stream()` 加一个折叠。文本直接拼接不加分隔，工具调用按到达顺序保留，provider 的 `done` 事件没带 `usage` 时回复里就没有该字段。

### 错误码

| 错误码 | 何时抛出 | 消息 |
|---|---|---|
| `LLM_INVALID_REQUEST` | 请求不过最小契约 | `invalid chat request: <失败的那条规则>` |
| `LLM_NO_PROVIDER` | `route.provider` 没有注册 | `no llm provider registered for "<provider>"` |
| `LLM_PROVIDER_FAILED` | 工厂抛错、provider 流抛错，或 `call()` 没看到 `done` | `provider "<provider>" failed: <原始消息>`，或 `provider stream ended without a done event` |

公开面上抛出的每个拒绝都是带这三个码之一的 `LlmError`，每个码的消息都点明失败的那个字段。

### 不变量

- 校验与查找是同步的；格式错误的请求永远到不了 provider。
- provider 收到的是每一层都冻结的深拷贝；它改不动调用方的数据。
- 每次 `stream()`/`call()` 只调一次工厂、只开一次 provider 流。
- 流事件按 provider 的顺序、以同一批对象转发，不插入、不合并、不丢弃。
- `done` 从不被合成；`stream()` 可以在没有它时正常结束，只有 `call()` 把它当失败。
- 注册身份按次：注销一次较早的注册摘不掉较新的那个。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `LlmRegistry`：注册、`has`、`stream`、`call`、请求校验、拷贝与冻结、错误归一、`ctx.llm` 增强与默认导出 |
| [`src/types.ts`](src/types.ts) | `ProviderId`、`ModelRoute`、`LlmRole`、`LlmMessage`、`ToolSchema`、`LlmUsage`、`ChatRequest`、`FinishReason`、`ToolCall`、`StreamEvent`、`ChatReply`、`LlmProvider`、`ProviderFactory`、`LlmErrorCode`、`LlmError` |
| [`tests/llm.spec.ts`](tests/llm.spec.ts) | 十三条契约测试，全部对着脚本化的 provider |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

多数调用方看包级约定就够了；需要下面的机制时再读这些。

- [`src/types.ts`](src/types.ts)——这一层的全部形状，没有行为；注释解释了为什么 `model` 对注册表不透明。
- [`tests/llm.spec.ts`](tests/llm.spec.ts)——对着脚本化 provider 的十三条契约：注册、校验、透传、归一、聚合、冻结、非普通对象拒绝、取消与 fiber 作用域注册。
- [`../../llm/deepseek/src/index.ts`](../../llm/deepseek/src/index.ts)——用真实 HTTP API 填这个契约的 provider，`fetch` 可注入，因此仍然可测。
- [DSH 参考实现](../../../../deepseek-harness/packages/llm/llm/README.md)——参考实现里更大范围的 provider 中立服务，可作对比。

-----

<a id="model-experience"></a>
## 模型体验

本包在每次模型请求的路径上，但它不做任何格式化。模型看到什么由 provider 适配器决定；注册表唯一的保证是请求完整且未被改写地到达。

### 模型看到什么

调用方构造的消息，按调用方顺序，`role`、`content`、`toolCallId`、`name` 与 `toolCalls` 都保持原样；给出 `tools` 时是那张表，每个 `parameters` 对象原样透传；给出 `maxTokens` 与 `temperature` 时一并交给 provider；`route.model` 作为模型名。注册表不加系统提示词、不加消息、不加工具、不加元数据，也不删任何东西：不去空白、不重排、不去重、不改写历史。

### Token 影响

没有。本包不统计、不估算、不截断、不设上限；`maxTokens` 原样传递，回复里的 `usage` 是 provider 报的。提示词里不注入任何东西，所以注册表本身贡献零 token。

### KV Cache 影响

自身没有。调用之间不保留缓存状态，消息数组被拷贝、冻结后原样转发，因此只要调用方的消息不变，实现前缀缓存的 provider 看到的就是内容稳定的前缀。缓存命中、未命中与过期都归 provider。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

这些是当前约定本身的约束，不是任务积压。

- **一次调用只尝试一次。** 没有重试、没有退避、没有备用 provider、没有负载均衡；失败只暴露一次，由调用方决定怎么办。
- **流中途失败会丢掉聚合结果。** `call()` 直接拒绝，已经拿到的文本也没了；在意部分输出就用 `stream()`。
- **一个 provider 一个注册槽位。** 最后注册的工厂生效；没有优先级列表，也没有多 provider 路由。
- **`has()` 不看模型。** 注册过的 provider 对任何模型名都答 `has()` 为真，包括它自己会拒绝的那些。
- **请求数据必须是普通 JSON。** `Date`、`Map`、`Set`、`Buffer` 与类实例会以 `LLM_INVALID_REQUEST` 被拒绝，消息里点名出问题的路径；它们不会被静默转换，调用方必须在构造请求前把这类值序列化。
- **取消不由本包负责。** 信号原样转发；注册表既不中止也不翻译它。
- **没有用量统计。** `done` 带 `usage` 时才拷贝过来；跨调用不做任何累计。
- **不执行工具。** `toolCalls` 只是数据；执行归工具执行器。
- **不合成 `done`。** `stream()` 可以在没有 `done` 时结束，需要结尾的调用方自己补。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁；`LlmRegistry`、`LlmError` 与每个导出类型都写了带 `@param`/`@returns` 的 JSDoc。
- `npm test`——`packages/**/tests/*.spec.ts` 下的 node:test 契约；本包十三条只用脚本化 provider，没有一条测试需要 key 或网络。
- `package.json` 只导出 `.` → `src/index.ts`；`cordis` 是唯一的 peer dependency，本包不 import 别的包。
- 校验被刻意收得很窄：点明失败的那个字段就停，因为一个去猜模型语义的注册表得跟着每个 provider 一起改。

这里的交换是拿广度换深度：一个 provider 方法、三个错误码、一种冻结的请求形状，换来仓库里每个适配器面对同一套调用方契约。

</details>
