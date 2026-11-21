---
description: "`ctx.agents` 背后的 `AgentRegistry` 服务：实时注册表、`AgentHandle`、inbox 队列、每 Agent 一条 fiber，以及供创建、驱动与观察 Agent 的代码使用的 `agent/*` 事件。"
kind: "package-reference"
---

# @harness/agent

[English](README.md) | 中文

## 概述

`@harness/agent` 提供 `ctx.agents`：一个 `AgentRegistry` 服务，用来创建实时 Agent、为每个 Agent 交出 `AgentHandle`、把输入排进三个 inbox、跟踪生命周期状态，并发布四个 `agent/*` 事件。插件、UI 或编排器需要创建 Agent、投递输入、观察状态或等待空闲，又不希望绑定某个循环实现时，挂载这个包。它不含循环、模型调用、工具执行、历史存储与持久化——这些全部归 driver，本包只负责排队、跟踪与发布。挂载服务不会启动任何东西；在注册 driver 工厂之前，`create()` 以 `AGENT_NO_DRIVER` 拒绝。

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

### 挂载服务并注册 driver

`AgentRegistry` 继承 Cordis 的 `Service`，把自己注册为 `ctx.agents`，同时也是本包的默认导出。挂载服务只提供注册表，不启动任何 Agent。driver 以工厂函数注册，工厂收到每次 `create()` 的 `AgentOptions`。生效的是最后注册的工厂；`registerDriver()` 返回一个函数，只摘掉这一次注册。

```text
import { Context } from 'cordis'
import { AgentRegistry } from './src/index.ts'

const ctx = new Context()
await ctx.use(AgentRegistry) // provides ctx.agents

const unregister = ctx.agents.registerDriver((options) => makeDriver(options))
// ...
unregister()
```

`makeDriver` 代表一个返回 `AgentDriver` 的工厂：`start(agent, host)` 必需，`cancel(cause, keepInbox)` 与 `dispose()` 是可选钩子。每次 `create()` 调用一次工厂，时机在 `setup` 之后、Agent 发布之前。

### 创建与查找 Agent

`create()` 分配 `agent-<n>`、跑完 `setup`、发布 Agent，然后返回拥有它的 handle。

```text
const handle = await ctx.agents.create({
  id: 'planner',
  driver: { model: 'stub' }, // opaque payload forwarded to the factory
  setup(agentCtx, agent) {
    agentCtx.on('agent/inbox', (target, entry) => {
      if (target.id === agent.id) console.log(entry.kind, entry.content)
    })
  },
})

ctx.agents.get(handle.agent.id) // Agent | undefined
ctx.agents.list()               // readonly Agent[], in creation order
ctx.agents.roots()              // agents whose parent is undefined
```

`id` 归调用方所有：省略时注册表生成 `agent-<n>`。本包不建模存储或会话；agent 与 record 的绑定由 loop 负责。`parent` 原样记录，不做校验。`setup(agentCtx, agent)` 在 Agent 出现在 `list()` / `roots()` 之前执行；`agentCtx` 就是 `agent.ctx`，即为此 Agent 建的那条 fiber 的上下文。`driver` 原样转交给已注册工厂，因此同一个工厂可以服务多种 Agent 配置。`setup` 或工厂抛错时，`create()` 拒绝，注册表里不会留下这个 Agent。

### 从 handle 投递输入

handle 上有三个投递方法；`followup()` 与 `steer()` 还会唤醒空闲或失败的 Agent。

```text
handle.followup({ content: 'next turn', source: 'user' })      // nextTurn queue, wakes the driver
handle.steer({ content: 'tighten the step' })                  // nextStep queue, wakes the driver
handle.inject({ content: 'workspace notes', source: 'system' }) // injection queue, no wake

handle.cancel('user-abort')                // drop queued followup/steer, end idle
handle.cancel('soft', { keepInbox: true }) // keep them queued, stay running

await handle.whenIdle()
await handle.dispose()
```

`inject()` 不唤醒 driver、不改状态，也不会让等待中的 `whenIdle()` 完成。每次入队都会发出带 `InboxEntry`（`kind`、`content`、可选 `source`、`at`）的 `agent/inbox`。Agent 拆除后，`followup()`/`steer()`/`inject()` 抛出 code 为 `AGENT_DISPOSED` 的 `AgentError`；`cancel()` 什么也不做，`whenIdle()` 直接 resolve，`dispose()` 是空操作。

### 在 driver 里消费输入

driver 只通过自己的 host 读输入，不碰 handle。

```text
for (;;) {
  let entry: InboxEntry
  try {
    entry = await host.take()
  } catch {
    return // the agent was disposed
  }
  const injected = host.takeInjected()
  // run the turn: entry.content plus the injected entries
  host.idle()
}
```

`take()` 返回下一条 `followup` 或 `steer`，两个队列都空时挂起；Agent 拆除后以 `AGENT_DISPOSED` 拒绝。`takeInjected()` 取走全部注入条目，不碰 `followup`/`steer`。只有 `followup`/`steer` 队列都空时，`host.idle()` 才把 Agent 送回 `idle`，否则保持 `running`。`host.fail(error)` 把 Agent 置为 `failed`，并用这个错误拒绝等待中的 `whenIdle()`。`host.setStatus(next)` 允许 driver 直接设置状态，值变化时运行时发出 `agent/status`；`host.cause` 保存最近一次 `cancel()` 的原因，直到新的 `followup`/`steer` 清掉它，`host.disposed` 表示 Agent 是否已拆除。

### 等待、取消与拆除

`whenIdle()` 在 Agent 进入 `idle` 时完成，拆除后也完成；状态为 `failed` 时以 driver 上报的错误拒绝。`cancel(cause, options)` 通过 `cancel(cause, keepInbox)` 通知 driver，在未设 `keepInbox` 时清空排队的 `followup`/`steer`，最终停在 `idle` 或 `running`。`dispose()` 幂等：把 Agent 移出注册表、丢弃全部排队输入、结束挂起的 `take()`、调用 driver 的 `dispose()` 钩子、只发一次 `agent/disposed`，最后拆掉该 Agent 的 fiber。

### 观察事件

四个事件都发在服务上下文上，第一个参数是 Agent：

```text
ctx.on('agent/created', (agent) => {})
ctx.on('agent/status', (agent, previous, next) => {})
ctx.on('agent/inbox', (agent, entry) => {})
ctx.on('agent/disposed', (agent) => {})
```

每个监听器都会看到所有 Agent，所以按 `agent` 过滤，或者在 `agent.ctx`（`setup` 里拿得到）上注册，让监听器随该 Agent 的 fiber 一起撤销。一个普通 Agent 的生命周期事件依次是：`created`、`idle -> running`、每条输入一个 `inbox`、`running -> idle`，最后 `disposed`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节讲本包如何实现上面的行为；可观察的约定已写在[使用本包](#use-this-package)里。

### 设计理念

本包把约定与执行分开。`AgentRegistry` 是一个 Cordis 服务，拥有注册表、三个队列、状态值、事件流，以及每个 Agent 一条 fiber；driver 拥有真正发生的事情——循环、模型调用、工具、历史。消费方依赖 `@harness/agent` 和某个 driver 包，反过来不成立。让接缝保持窄的是两个机制：一个工厂槽位，最后注册者生效；每个 Agent 一条 fiber，使通过 `agent.ctx` 做的注册随 Agent 一起消失。

### 三队列与顺序

每种 `InboxKind` 有自己的队列。`followup` 与 `steer` 共用同一个入队时递增的序号，`take()` 取两个队头中序号更小的那条，所以跨队列的入队顺序得以保留。`inject` 没有序号，单独取。

```text
followup -> nextTurn  ┐
steer    -> nextStep  ┴─ take(): smaller seq first
inject   -> injected  ── takeInjected(): the whole queue
```

三次入队（包括 `inject`）都会发 `agent/inbox`。有挂起的 `take()` 时，条目一到就唤醒它。

### 状态机

```text
idle      --followup/steer--> running
failed    --followup/steer--> running
running   --host.idle(), empty queues--> idle
running   --host.fail(error)--> failed
running   --cancel(cause)--> cancelling --> idle | running
```

`idle` 与 `failed` 都接受新输入；状态值没变就不发事件。`host.idle()` 只是请求，不是命令：`followup`/`steer` 还有排队时 Agent 保持 `running`，`whenIdle()` 不会完成。对空闲 Agent 调 `cancel()` 不发状态事件，但仍会调用 driver 可选的 `cancel` 钩子。状态已是 `cancelling` 时再调 `cancel()` 会被忽略。

### fiber 与创建

`AgentRegistry.create()` 用每个注册表内的计数器生成 `agent-<n>`，再用 `ctx.use({ name: 'agent:<id>', apply() {} })` 建一条 fiber，并把 `fiber.ctx` 作为 `agent.ctx`。顺序是：建 fiber、跑 `setup`、调工厂、把 Agent 放进注册表、发 `agent/created`、启动 driver。`setup` 或工厂同步抛错发生在发布之前，回滚 fiber 即可，注册表不受影响；`driver.start()` 同步抛错发生在发布之后，回滚走完整拆除。`driver.start()` 返回的 Promise 被拒绝则把 Agent 置为 `failed`。每个 Agent 的注册表条目由拆除回调移除，fiber 最后拆，因此通过 `agent.ctx` 注册的 effect 与监听器会全部撤销。

### 取消语义

`cancel(cause, { keepInbox })` 先记下原因，Agent 原本不空闲时置为 `cancelling`，再调用 driver 可选的 `cancel(cause, keepInbox)`。它不等待异步的 driver 取消：`cancel()` 一返回，状态就落定；被拒绝的取消 Promise 会把 Agent 置为 `failed`。默认 `keepInbox: false` 清空 `followup` 与 `steer` 队列，Agent 回到 `idle`；`keepInbox: true` 保留排队条目，只要队列里还有条目，Agent 就回到 `running`，`whenIdle()` 继续等队列排空。`cancel()` 从不清空注入队列。

### 拆除

`dispose()` 幂等，多个调用方共用同一个 Promise。它标记已拆除、移出注册表、清空三个队列、用 `AGENT_DISPOSED` 拒绝挂起的 `take()`、让等待中的 `whenIdle()` 完成、调用 driver 的 `dispose()` 钩子、只发一次 `agent/disposed`，最后拆 fiber。拆除不发状态事件。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `AgentRegistry` 服务：driver 注册、创建事务、注册表查询、`ctx.agents` 增强与默认导出 |
| [`src/types.ts`](src/types.ts) | `AgentStatus`、inbox 词汇、`Agent`、`AgentHandle`、`AgentOptions`、`AgentError` |
| [`src/runtime-types.ts`](src/runtime-types.ts) | `AgentDriver`、`AgentDriverHost` 与 `agent/*` 事件声明 |
| [`src/internal.ts`](src/internal.ts) | `AgentRuntime`：队列、序号、状态机、fiber 与拆除 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

多数消费方看包级约定就够了；需要周边机制或设计出处时再读下面这些。

- [`src/internal.ts`](src/internal.ts)——队列、状态迁移与每 Agent 的 fiber 都在一个文件里。
- [`tests/agent.spec.ts`](tests/agent.spec.ts)——十条行为契约：顺序、状态事件、取消语义与拆除。
- [DSH 参考实现](../../../../deepseek-harness/packages/core/agent/README.md)——本包的目录布局与 README 结构参照了它。

-----

<a id="model-experience"></a>
## 模型体验

本包不产生模型请求。模型看到什么由循环决定，不由本包决定。

### 模型看到什么

没有直接关系。`followup`、`steer`、`inject` 把字符串交给 driver，并记下 `kind`、`content`、可选的 `source` 与 `at`；这条输入会变成历史、系统提示词、工具结果还是被丢弃，全由 driver 决定。本包没有消息格式、没有提供方，也没有模型选择。

### Token 影响

本包不计量也不产生。它不统计、不截断、不发送 token；token 开销取决于 driver 怎么处理这些条目。

### KV Cache 影响

没有。本包不持有提示词前缀、不持有消息历史、不持有缓存状态。缓存行为属于循环以及它背后的提供方。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

这些是当前约定本身的约束，不是任务积压。

- **事件是全局的。** `agent/*` 发在服务上下文上，Agent 作为参数传入，没有按 Agent 隔离的事件通道。按 `agent` 参数过滤，或者在 `agent.ctx` 上注册——后者的监听器随该 Agent 的 fiber 撤销，但只要 Agent 还活着，它看到的仍是全局事件流。
- **`parent` 只记录，不校验。** 父 Agent 可以不存在、已经拆除，或属于另一个注册表。`roots()` 只是一个过滤器，没有树操作、级联或归属检查。
- **一个注册表只有一个 driver 工厂槽位。** 最后注册的工厂生效；`options.driver` 是原样转交的载荷，不是挑选 driver 的手段。
- **`cancel()` 不碰注入队列。** 默认只清 `followup`/`steer`；已注入的条目会留到 driver 取走或 Agent 被拆除。
- **没有历史，也没有持久化。** 队列在内存里；拆除即丢弃排队条目，Agent 的一切都熬不过重启，也无从回放。
- **没有循环、工具、权限与沙箱。** 本包是约定与注册表；执行在 driver 里。
- **`whenIdle()` 被拒绝不会重启 driver。** 进入 `failed` 后，新的 `followup`/`steer` 会报 `running`，但没有任何东西会重启已经停止取输入的 driver；恢复是 driver 的事。
- **没有背压。** 三个队列无界，handle 上的方法都是同步且返回 `void`。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁。
- `npm test`——`packages/**/tests/*.spec.ts` 下的契约测试。
- `npx tsx tmp/agent-demo.ts`——打印事件时间线并断言它。

本包是重建中的契约层。循环、模型调用、工具与历史属于建立在此约定之上的独立包；没有这些包，本包照样能用，上面描述的行为以十条契约测试为准。

</details>
