---
description: "会话持久化 service definition（ctx.sessionPersistence）：打开或恢复 record、改写会话元数据、列出会话并 flush 待写入。"
kind: "package-reference"
---

# @new-harness/session-persistence

[English](README.md) | 中文

## Summary

`@new-harness/session-persistence` 声明 `ctx.sessionPersistence`。它是 seam，不是存储：抽象类 `SessionPersistenceService` 固定了消费方可以调用的七个方法——`open`、`handOver`、`setTitle`、`updateMeta`、`latest`、`list`、`flush`——由后端包实现。`OpenedSession` 带恢复出来的 `record`、它的 `sessionId` 以及这次打开是不是新建的；它故意没有文件路径，会话存在哪里是后端的事。`flush()` 只是等串行链排空的屏障：提交点已经在 `record.append()` 上，写失败当场 reject，没有滞后失败可汇报。loop 的检查点屏障仍然等待它。写权是 seam 的一部分：`open()` 取会话文件的生命周期租约，第二个写者当场失败；接同一个已打开的会话必须显式交接（`open(id, { takeOver })` 或 `handOver(id, to)`）。seam 还导出 `repairDanglingToolCalls(record)`：恢复时把「有 tool call、没有 tool/result」的调用补成明确的 `isError: true` 结果：有 `tool/call` 的记 `TOOL_OUTCOME_UNKNOWN:`（可能执行过，重试前要核实副作用），没有 `tool/call` 的记 `TOOL_NOT_STARTED:`（从未开始，可以安全重试）。

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations](#known-limitations)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

消费方从 seam 取类型，不从后端取：

```text
import { normalizeSessionBudget } from '@new-harness/session-persistence'
import type { OpenedSession, SessionMeta } from '@new-harness/session-persistence'

const opened: OpenedSession = await ctx.sessionPersistence.open(sessionId)
await ctx.sessionPersistence.updateMeta(opened.sessionId, { title: 'Named' })
const budget = normalizeSessionBudget({ maxTotalTokens: 100_000 }) // 校验并冻结
await ctx.sessionPersistence.updateMeta(opened.sessionId, { budget })
await ctx.sessionPersistence.updateMeta(opened.sessionId, { budget: undefined }) // 清除
await ctx.sessionPersistence.flush()
```

后端继承抽象类并沿用同一个服务键：

```text
import { SessionPersistenceService } from '@new-harness/session-persistence'

class MyStore extends SessionPersistenceService {
  async open(sessionId?: string) { /* ... */ }
  async setTitle(sessionId: string, title: string) { /* ... */ }
  async updateMeta(sessionId: string, patch: Partial<SessionMeta>) { /* ... */ }
  async latest() { /* ... */ }
  async list() { /* ... */ }
  async flush() { /* ... */ }
}
```

## Understand the implementation

基类构造函数用固定键 `'sessionPersistence'` 注册服务，所以每个 provider 都通过 `ctx.sessionPersistence` 被取到。这个类不持有状态，也不做 I/O；子类保留自己的字段与构造函数（路径、连接池、内存表）。`open()` 是唯一可能新建会话的方法：没给 id 时新建；给了 id 时恢复已存在的会话；`options.mustExist: true` 让「id 不存在」直接报错，而不是悄悄新建（resume 路径用它）；`options.takeOver` 给出本进程内当前持有写权的服务，由 `handOver` 把 record 与写权一起交过来。`open()` 是纯读，不补任何事件。`flush()` 属于契约：harness 在 dispose 时 flush，它等所有在途的提交与 header 改写完成。

`SessionMeta` 里的 `provider` / `model` / `reasoningEffort` 是**会话当前的模型选择**：创建时写入 provider 与 model，运行时切换由组装层通过 `updateMeta()` 覆写这三个字段（省略 `reasoningEffort` 表示清掉会话级覆盖）。恢复会话时读取它们就是恢复选择；`title`、`createdAt`、`parent` 是随 header 一起持久化的其余元数据。`mode` 是会话运行的 Agent 模式 id（创建时写入；入口显式给了模式也会写回；运行中切模式由宿主释放 harness 后用同一个 sessionId 和新模式恢复，同样写回）；当前格式的会话恢复时一定有它，缺 mode 直接报错，不回落到 `react`。`budget` 是可选的会话 token 预算（`{ maxInputTokens?, maxOutputTokens?, maxTotalTokens }`）：seam 提供 `normalizeSessionBudget()`，让所有消费方按同一形状校验（未知字段、缺 `maxTotalTokens`、非正整数一律拒绝），组装层在创建/更新时经 `updateMeta()` 持久化。清除就是传 `budget: undefined`；后端怎么序列化合并后的元数据由它决定，字段缺省表示「没有预算」。

### 恢复修复

`repairDanglingToolCalls(record)` 扫描 record：一条 `assistant/message.toolCalls` 如果没有任何 `tool/result` 应答，就追加一条 `tool/result`，`callId` 不变、`isError: true`。内容按 `tool/call` 证据分两种：有 `tool/call` 的以 `TOOL_OUTCOME_UNKNOWN:` 开头，说明不要自动重试、先验证副作用；没有 `tool/call` 的以 `TOOL_NOT_STARTED:` 开头，说明从未开始、可以安全重试。已有结果的调用不受影响；重复扫描是幂等的。`open()` 不写事件：修复由 loop 在新一轮开始前调用一次，覆盖恢复与同进程失败后继续两种情况。

这是**记录的完整性**修复，不是副作用的恰好一次：检查点只保证已写进 record 的工作不丢；工具是否真的执行过、外部副作用是否发生，记录本身无法证明，所以 `outcome-unknown` 结果既不重放也不重试；`not-started` 的调用本来就没有副作用可重放。

## Further Exploration

- [`@new-harness/session-persistence-jsonl`](../persistence-jsonl/README.md)——实现这个 seam 的 JSONL 后端。
- [`@new-harness/session-title`](../title/README.md)——从第一条 user 消息派生标题并调用 `setTitle`。
- [`@new-harness/bundle-core`](../../bundle/core/README.md)——挂载服务并通过它读会话 id。

## Model Experience

### What the model sees

模型看不到额外内容。恢复出来的事件通过 record 的 `deriveMessages()` 进入模型历史；标题只出现在 UI 面。

### Token effect

无；seam 不往 prompt 加内容。

### KV Cache effect

无。

## Known Limitations

- **契约里没有文件位置。** 需要路径的调用方只能下转型到自己的后端类型；seam 把路径处理留在消费方之外。
- **没有分页。** `list()` 返回全部会话 id；会话很多时排序成本由后端自己决定。
- **没有 fork/export 辅助。** 复制会话前缀是后端函数（JSONL 包的 `forkSession`），不在 service 里。
- **没有并发契约。** 两个写者同时打开同一会话时会发生什么，seam 不规定。
- **没有迁移钩子。** 格式旧的后端必须显式报错，而不是通过这个接口做迁移。

## Dev Note

这个 seam 存在，是为了让 agent 层开会话时不 import JSONL 实现。把 `file` 挡在 `OpenedSession` 外面，才让这个分离是真的：契约一旦点名文件，所有消费方就开始依赖存储布局。
