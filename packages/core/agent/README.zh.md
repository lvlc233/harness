---
description: "`ctx.agents` 背后的 `AgentRegistry` 服务：实时注册表、`AgentHandle`、单条投递队列加一条注入通道、每 Agent 一条 fiber，以及供创建、驱动与观察 Agent 的代码使用的 `agent/*` 事件。"
kind: "package-reference"
---

# @new-harness/agent

[English](README.md) | 中文

## 概述

`@new-harness/agent` 提供 `ctx.agents`：一个 `AgentRegistry` 服务，用来创建实时 Agent、为每个 Agent 交出 `AgentHandle`、把输入排进单条投递 FIFO 外加一条独立的注入通道、跟踪生命周期阶段，并发布五个 `agent/*` 事件。插件、UI 或编排器需要创建 Agent、投递输入、观察阶段与失败、或等待空闲，又不希望绑定某个循环实现时，挂载这个包。它不含循环、模型调用、工具执行、历史存储与持久化——这些全部归 driver，本包只负责排队、跟踪与发布。挂载服务不会启动任何东西；在注册 driver 工厂之前，`create()` 以 `AGENT_NO_DRIVER` 拒绝。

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
import { brandString } from '@new-harness/brand'
import type { AgentId } from './src/index.ts'

const handle = await ctx.agents.create({
  id: brandString<AgentId>('planner'), // omit to let the registry allocate agent-<n>
  driver: { model: 'stub' },           // opaque payload forwarded to the factory
  setup(agentCtx, agent) {
    agentCtx.on('agent/inbox', (observed, entry) => {
      if (observed.id === agent.id) console.log(entry.content, entry.metadata)
    })
  },
})

ctx.agents.get(handle.agent.id) // Agent | undefined
ctx.agents.list()               // readonly Agent[], in creation order
ctx.agents.each((agent) => {})  // existing + future agents; returns a disposer
```

`id` 归调用方所有，但不是裸字符串：它是来自 `@new-harness/brand` 的 `AgentId` brand，与 record id 或任何其他 branded id 在类型上不可互换。省略它，注册表生成 `agent-<n>`。本包不建模存储或会话；agent 与 record 的绑定由 loop 负责。本包也不建模关系：没有 parent、没有 children、没有树、没有边查询——关系形状归 relation 包。`setup(agentCtx, agent)` 在 Agent 出现在 `list()` 之前执行；`agentCtx` 就是 `agent.ctx`，即为此 Agent 建的那条 fiber 的上下文。`driver` 原样转交给已注册工厂，因此同一个工厂可以服务多种 Agent 配置。`setup` 或工厂抛错时，`create()` 拒绝，注册表里不会留下这个 Agent。

### 从 handle 投递输入

`send(input, options?)` 把一条用户消息排进单条 FIFO；`inject(input)` 走一条不属于投递的独立通道。

```text
handle.send({ content: 'next input', source: 'user' })              // the delivery queue, wakes the driver
handle.send({ content: 'quiet note' }, { wake: false })              // queued only, no wake
handle.send({ content: 'tagged' }, { metadata: { target: 'step' } }) // opaque metadata for the driver
handle.inject({ content: 'workspace notes', source: 'system' })      // injection channel, never wakes

handle.cancel({ kind: 'user' })                                      // stop, drop the queue, end idle
handle.cancel({ kind: 'hook', reason: 'soft' }, { keepInbox: true }) // keep the queue, stay running

await handle.whenIdle()
await handle.dispose()
```

`wake` 默认 true。`wake: false` 时条目只是入队，什么也不唤醒：挂起的 `take()` 继续挂起，条目要等到下一次唤醒才交给 driver。`metadata` 对 Agent 不透明：它被原样复制进条目并原样转交，因此 driver 可以定义自己的边界标签（循环可能读 `metadata.target`，图 driver 可能是别的）。`inject()` 不唤醒 driver、不改阶段、不让等待中的 `whenIdle()` 完成，也不碰投递队列；driver 随时用 `takeInjected()` 取走它，它变成历史、系统提示词还是什么都不是，由 driver 决定。每次 `send()` 都会发出 `agent/inbox`，带上存下的 `InboxEntry`（`content`、可选 `source`、可选 `metadata`、`at`）；`inject()` 不发事件。Agent 拆除后，`send()` 与 `inject()` 抛出 code 为 `AGENT_DISPOSED` 的 `AgentError`；`cancel()` 什么也不做，`whenIdle()` 直接 resolve，`dispose()` 是空操作。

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

`take()` 按入队顺序返回下一条投递条目，投递队列为空时挂起——但只有唤醒才交接条目，所以队列里只有 `wake: false` 的条目时 `take()` 仍然挂起。Agent 拆除后以 `AGENT_DISPOSED` 拒绝。`takeInjected()` 取走整条注入通道，不碰投递队列。只有投递队列为空时，`host.idle()` 才把 Agent 送回 `idle`，否则保持 `running`。`host.fail(error)` 发出 `agent/error`，用这个错误拒绝等待中的 `whenIdle()`，然后把 Agent 送回 `idle`——失败是事件，不是阶段。`host.setPhase(next)` 允许 driver 直接设置阶段，值变化时运行时发出 `agent/phase`；`host.cause` 保存最近一次 `cancel()` 的原因，直到下一次 `send()` 清掉它；`host.disposed` 表示 Agent 是否已拆除。

### 等待、取消与拆除

`whenIdle()` 在 Agent 进入 `idle` 且没有 driver 尚未结算的条目时完成，拆除后也完成；一次活动失败会以上报的错误拒绝它，同时把 Agent 留在 `idle`，可以继续接收输入。`cancel(cause?, options?)` 接收类型化的 `CancelCause`——省略时为 `{ kind: 'user' }`，另有 `{ kind: 'parent' }`、`{ kind: 'hook', reason }` 与 `{ kind: 'disposed' }`——并把同一个原因和解析后的 `keepInbox` 交给 driver 可选的 `cancel(cause, keepInbox)` 钩子。默认丢弃投递队列，等 driver 结算后 Agent 停在 `idle`；`keepInbox: true` 时排队条目保留，只要还有条目，Agent 就回到 `running`。`dispose()` 幂等：把 Agent 移出注册表、丢弃排队的投递与注入、拒绝挂起的 `take()`、让等待中的 `whenIdle()` 完成、调用 driver 的 `dispose()` 钩子、只发一次 `agent/disposed`，最后拆掉该 Agent 的 fiber。

### 观察事件

五个事件都发在服务上下文上，第一个参数是 Agent：

```text
ctx.on('agent/created', (agent) => {})
ctx.on('agent/phase', (agent, previous, next) => {})
ctx.on('agent/inbox', (agent, entry) => {})
ctx.on('agent/error', (agent, error) => {})
ctx.on('agent/disposed', (agent) => {})
```

每个监听器都会看到所有 Agent，所以按 `agent` 过滤，或者在 `agent.ctx`（`setup` 里拿得到）上注册，让监听器随该 Agent 的 fiber 一起撤销。`agent/phase` 只在值真正变化时发出，并带上 `previous` 与 `next`；`agent/error` 携带失败，从不是阶段迁移——发出它时 Agent 已经在回 `idle` 的路上。一个普通 Agent 的生命周期事件依次是：`created`、`idle -> running`、每次 `send()` 一个 `inbox`、`running -> idle`，最后 `disposed`。从非空闲阶段取消会多出 `running -> stopping`，随后 `stopping -> idle`（保留队列时为 `stopping -> running`）；一次失败则在回到 `idle` 之前多出一个 `error`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节讲本包如何实现上面的行为；可观察的约定已写在[使用本包](#use-this-package)里。

### 设计理念

本包把约定与执行分开。`AgentRegistry` 是一个 Cordis 服务，拥有注册表、投递队列、注入通道、阶段值、事件流，以及每个 Agent 一条 fiber；driver 拥有真正发生的事情——轮次、步骤、汇合、模型调用、工具、历史。消费方依赖 `@new-harness/agent` 和某个 driver 包，反过来不成立。让接缝保持窄的是两个机制：一个工厂槽位，最后注册者生效；每个 Agent 一条 fiber，使通过 `agent.ctx` 做的注册随 Agent 一起消失。

### 队列与顺序

只有一条投递队列，FIFO，没有轮次或步骤的概念。入队顺序就是投递顺序；消息上除了 `content`、可选的 `source` 标签、Agent 从不读取的不透明 `metadata`，以及一个入队时间戳之外，不附加任何东西。注入是一条独立通道，与投递没有顺序耦合。

```text
send(...)   -> delivery FIFO ── take(): after a wake, in enqueue order
inject(...) -> injected      ── takeInjected(): the whole channel
```

`take()` 由同一个唤醒标志把关。只有 `wake` 不为 `false` 的 `send()` 会置位；标志未置位时，即使队列非空 `take()` 也挂起。所以 `wake: false` 的投递只让队列变长，不通知任何人；下一次唤醒的投递会按入队顺序把挂起的 taker 全部放行——这就是为什么安静条目会比后入队的响亮条目先交付。队列空了，放行停止，标志清除。注入从不置位该标志，也从不放行 `take()`。

刻意没有：`turn`、`step`、优先级，或任何其他推进单位。那些是 driver 的词汇；循环可能解释 `metadata.target`，批处理或图 driver 可能完全忽略它。

### 阶段迁移

```text
idle     --send(wake: true)-------------> running
running  --host.idle(), queue empty-----> idle
running  --host.fail(error)-------------> idle, after agent/error
running  --cancel(cause)----------------> stopping --> idle | running
idle     --cancel(cause)----------------> idle        (no phase event)
```

只有三个阶段：`idle`、`running`、`stopping`。失败不在其中：`host.fail()`，以及被拒绝的 `driver.start()` 或 `driver.cancel()` Promise，都会发出 `agent/error`、拒绝等待中的 `whenIdle()`，然后把 Agent 送回 `idle`，下一次 `send()` 无需任何复位步骤即可工作。阶段值没变就不发事件。`host.idle()` 只是请求，不是命令：投递条目还有排队时 Agent 保持 `running`，`whenIdle()` 不会完成。空闲 Agent 上的 `wake: false` 投递不会改变 `idle`。对空闲 Agent 调 `cancel()` 不发阶段事件，但仍会调用 driver 可选的 `cancel` 钩子；只有从非空闲阶段取消时，`stopping` 才是可观察的。阶段已是 `stopping` 时再调 `cancel()` 会被忽略。

### fiber 与创建

`AgentRegistry.create()` 用每个注册表内的计数器生成 `agent-<n>`（用 `brandString<AgentId>` 打上 brand），再用 `ctx.use({ name: 'agent:<id>', apply() {} })` 建一条 fiber，并把 `fiber.ctx` 作为 `agent.ctx`。顺序是：建 fiber、跑 `setup`、调工厂、把 Agent 放进注册表、发 `agent/created`、启动 driver。`setup` 或工厂同步抛错发生在发布之前，回滚 fiber 即可，注册表不受影响；`driver.start()` 同步抛错发生在发布之后，回滚走完整拆除。`driver.start()` 返回的 Promise 被拒绝则发出 `agent/error`，Agent 留在 `idle`。每个 Agent 的注册表条目由拆除回调移除，fiber 最后拆，因此通过 `agent.ctx` 注册的 effect 与监听器会全部撤销。

### 取消语义

`cancel(cause, { keepInbox })` 先记下原因，Agent 原本不空闲时置为 `stopping`，再调用 driver 可选的 `cancel(cause, keepInbox)`。调用本身不等异步取消：还有已交给 driver、尚未结算的条目时，阶段停在 `stopping`，直到 driver 用 `idle()`/`fail()` 报告收尾；没有在飞条目时立即落 `idle`。被拒绝的取消 Promise 会发出 `agent/error` 并回到 `idle`。默认 `keepInbox: false` 清空投递队列与唤醒标志，结算后 Agent 回到 `idle`；`keepInbox: true` 保留排队条目、重新置位唤醒标志，只要队列里还有条目，Agent 就回到 `running`，`whenIdle()` 继续等队列排空。`cancel()` 从不清空注入通道，后续的 `send()` 会清掉记下的原因。

### 拆除

`dispose()` 幂等，多个调用方共用同一个 Promise。它标记已拆除、移出注册表、清空投递队列与注入通道、用 `AGENT_DISPOSED` 拒绝挂起的 `take()`、让等待中的 `whenIdle()` 完成、调用 driver 的 `dispose()` 钩子、只发一次 `agent/disposed`，最后拆 fiber。拆除不发阶段事件。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `AgentRegistry` 服务：driver 注册、创建事务、注册表查询、`ctx.agents` 增强与默认导出 |
| [`src/types.ts`](src/types.ts) | `AgentId`、`AgentPhase`、`InboxEntry`、`Injection`、`SendOptions`、`CancelCause`、`Agent`、`AgentHandle`、`AgentOptions`、`AgentError` |
| [`src/runtime-types.ts`](src/runtime-types.ts) | `AgentDriver`、`AgentDriverHost` 与五个 `agent/*` 事件声明 |
| [`src/internal.ts`](src/internal.ts) | `AgentRuntime`：队列、序号、唤醒标志、阶段迁移、driver host、fiber 与拆除 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

多数消费方看包级约定就够了；需要周边机制或设计出处时再读下面这些。

- [`src/internal.ts`](src/internal.ts)——队列、唤醒把关、阶段迁移与每 Agent 的 fiber 都在一个文件里。
- [`tests/agent.spec.ts`](tests/agent.spec.ts)——十三条行为契约：顺序、唤醒把关、注入、阶段事件、取消语义、失败与拆除。
- [DSH 参考实现](../../../../deepseek-harness/packages/core/agent/README.md)——本包的目录布局与 README 结构参照了它。

-----

<a id="model-experience"></a>
## 模型体验

本包不产生模型请求。模型看到什么由循环决定，不由本包决定。

### 模型看到什么

没有直接关系。`send()` 通过投递队列把字符串交给 driver；`inject()` 通过一条独立通道交给它。本包为投递记下 `content`、可选的 `source`、可选的不透明 `metadata` 与 `at`，为注入记下 `content`、可选的 `source` 与 `at`；这条输入会变成历史、系统提示词、工具结果还是被丢弃，全由 driver 决定。本包没有消息格式、没有提供方，也没有模型选择。

### Token 影响

本包不计量也不产生。它不统计、不截断、不发送 token；token 开销取决于 driver 怎么处理这些条目。

### KV Cache 影响

没有。本包不持有提示词前缀、不持有消息历史、不持有缓存阶段。缓存行为属于循环以及它背后的提供方。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

这些是当前约定本身的约束，不是任务积压。

- **事件是全局的。** `agent/*` 发在服务上下文上，Agent 作为参数传入，没有按 Agent 隔离的事件通道。按 `agent` 参数过滤，或者在 `agent.ctx` 上注册——后者的监听器随该 Agent 的 fiber 撤销，但只要 Agent 还活着，它看到的仍是全局事件流。
- **关系不属于 Agent。** `ctx.agents` 只建模身份、生命周期与投递：没有 parent 字段、没有 children、没有树、也没有边查询。`sub`、`workflow` 这类关系形状归 relation 包，"roots" 是对那些边的查询。
- **一个注册表只有一个 driver 工厂槽位。** 最后注册的工厂生效；`options.driver` 是原样转交的载荷，不是挑选 driver 的手段。
- **`cancel()` 不碰注入通道。** 默认只清投递队列；已注入的条目会留在内存里，直到 driver 取走或 Agent 被拆除。
- **失败只是一个事件。** `agent/error` 携带错误，阶段永远不会变成 `failed`。错过事件的监听器无法从 `Agent` 把错误读回来，也没有重试计数或错误历史。
- **拆除对 handle 是终局。** 调用 `dispose()` 之后，`send()` 与 `inject()` 抛出 `AGENT_DISPOSED`，而 `cancel()`、`whenIdle()` 与再次 `dispose()` 都是安静的空操作；排队的投递与注入被丢弃，无法重放。
- **没有历史，也没有持久化。** 队列在内存里；Agent 的一切都熬不过重启，也无从回放。
- **没有循环、工具、权限与沙箱。** 本包是约定与注册表；执行在 driver 里。
- **没有背压。** 投递队列与注入通道都无界，handle 上的方法都是同步且返回 `void`。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁。
- `npm test`——`packages/**/tests/*.spec.ts` 下的契约测试。
- `npx tsx tmp/agent-demo.ts`——打印事件时间线并断言它。

本包是重建中的契约层。循环、模型调用、工具与历史属于建立在此约定之上的独立包；没有这些包，本包照样能用，上面描述的行为以十三条契约测试为准。

</details>
