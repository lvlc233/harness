---
description: "agent 间消息：由 agent-relation 单父树授权的点对点与同父广播投递、按 offset 的持久 inbox、session record 审计，以及不唤醒模型的 pre-step 注入。"
kind: "package-reference"
---

# @new-harness/agent-messages

[English](README.md) | 中文

## Summary

`@new-harness/agent-messages` 在父子委派之外补了一条兄弟/广播通道：注册 `ctx.agentMessages` 并挂载三个工具 `agent_send`、`agent_broadcast`、`agent_inbox`。投递权限只看 `ctx.agentRelations` 的运行时单父树：父↔子、同父兄弟可以互发；其余组合拒绝并说明原因，未知 agent 直接报错而不是静默丢弃。消息不会唤醒收件方的模型：它同时被排进 pre-step 注入队列（收件方下一步可见）和收件方持久 inbox（`agent_inbox` 按 offset 读取）。每条消息还会镜像成一条 `agent/message` 事件写进发送方 session record 作审计；该事件没有 projection，因此永远不会进入任何模型历史。

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

```text
import { mountAgentMessages } from '@new-harness/agent-messages'

const dispose = mountAgentMessages(ctx, { home })   // 需要已挂 ctx.agents、ctx.agentRelations 与 ctx.tools
dispose()
```

选项：

| 选项 | 含义 |
|---|---|
| `home` | harness home；持久 inbox 写在 `<home>/agent-messages/` |
| `maxTextChars` | 单条消息上限（按码点，默认 4000）；超限直接拒绝，绝不截断 |
| `inboxLimit` | `agent_inbox` 默认单页条数（默认 20） |
| `maxInboxLimit` | 请求单页条数的硬上限（默认 50，必须 ≥ `inboxLimit`） |

工具：

| 工具 | 参数 | 结果 |
|---|---|---|
| `agent_send` | `to`（agent id）、`text` | 一行：`message <id>  from=<from> to=<to>  kind=direct  delivered=<bool>  recorded=<bool>` |
| `agent_broadcast` | `text` | 首行 `broadcast <id>  from=<from>  recipients=N`，之后每个兄弟一行 `-> <to>  message=<id>  delivered=<bool>  recorded=<bool>` |
| `agent_inbox` | 可选 `offset`、`limit` | 首行 `inbox <agent>  offset=<o> next=<n> total=<t>`，之后每条消息一段（`[i] from=… kind=… at=…` 加缩进正文）；空时 `(no messages)` |

服务 `ctx.agentMessages` 提供同名的强类型方法：`send(from, to, text)`、`broadcast(from, text)`、`inbox(agent, { offset?, limit? })`，以及 `storeDir`。`send`/`broadcast` 要求 agent 存活（树是运行时图）；`inbox` 刻意不要求，因此重启后的 harness 能按 id 读持久 inbox，没有 journal 的 id 返回空页。

调用方永远从工具执行上下文（`context.agent`）解析，模型参数里的 `from` 被忽略；不在 agent 上下文里调用会报 `this tool must be called by an agent`。

## Understand the implementation

**权限模型。** 唯一权威是 `ctx.agentRelations`（运行时单父树）。`send`/`broadcast` 先要求两端都是存活 agent（`unknown agent "x": it is not live in this harness`），拒绝给自己发，然后只放行三种形状：发送方是收件方的父、发送方是收件方的子、或两者同父。其余组合报 `agent "a" cannot message "b": they are in different trees (allowed: parent/child or a shared parent)`。广播只有一层：发送方的全部存活直接兄弟（同父）中除去自己。没有父的根 agent 没有兄弟，`broadcast` 报 `has no parent`；父没有其它存活子时报 `no live siblings`。这两种情况都不返回空成功。

**发送流程。** 校验正文与权限 → 构造消息 → 追加到收件人的持久 inbox → 尝试排 pre-step 注入 → 把 `agent/message` 事件镜像进发送方（或最近带 session 的祖先）的 session record。inbox 写在 record 之前，所以审计失败不会丢已投递消息；`recorded: false` 表示审计事件没写成，消息仍在 inbox。

**投递语义。** 一条消息做两件互相独立的事：

- **pre-step 注入（推送）。** 收件方存活且 runtime handle 可达时，服务调用 `handle.inject({ content, source: 'agent-message' })`。注入不唤醒 agent、不改变 phase、不发 `agent/inbox` 事件；loop 在收件方下一步开始时用 `host.takeInjected()` 取走，内容为 `[agent message] from=<from> to=<to> kind=<kind> id=<id>` 加正文。`delivered: true` 表示「已排进队列」，不是「模型已读」——收件方在下一步之前被销毁或取消，注入就被丢弃。
- **inbox（拉取）。** 无论是否注入，每条消息都会追加进收件人 inbox。`agent_inbox` 按绝对 offset 读取：读取幂等、不消耗任何状态，同一 offset 永远返回同一页。`nextOffset = offset + 返回条数`，不超过 `total`；`offset >= total` 返回空页。因为注入与 inbox 是两条路径，同一条消息可能被看到两次（一次注入、一次从旧 offset 拉取），模型应推进自己的 offset。广播给每个兄弟各生成一条独立消息，各自有 id、共享 `broadcastId`。

**持久化。** 两个真实存储：

- **持久 inbox**：`<home>/agent-messages/<agent-id 编码>.jsonl`，一行一条 JSON 消息。行号就是 offset，所以新进程用同一 `home` 挂服务就能按 offset 读回同一 inbox。同一文件的写通过 append 链串行。任何一行不是合法消息（例如崩溃截断的 append）都会带文件与行号报错，而不是被跳过——静默丢历史比可见的报错更糟。
- **session record 镜像**：`agent/message`（`id`、`from`、`to`、`kind`、`text`、`createdAt`、可选 `broadcastId`）追加进发送方 agent 的 record。子 agent 通常没有自己的 `sessionId`，服务会沿祖先找最近的带 session 的 agent，因此整棵父子树的消息都落在根会话里可审计。该事件没有 projection，`deriveMessages()` 与请求重建都忽略它：它不会出现在任何 agent 的模型历史里。

**为什么两个存储。** record 是会话审计，天然按会话划分，但只有绑定会话的 agent 才有，无法作为每个 agent id（含子 agent 与假 id）可寻址的 inbox。journal 直接按 agent id 键控，并给出 inbox 需要的精确 offset 语义。代价是消息内容存了两份（journal + record 事件）；这个取舍是刻意的，写在 Known Limitations 里。

**handle 可达性。** `ctx.agents.get(id)` 返回公开的 `Agent` 观察面；现行 runtime 在同一个对象上暴露 `handle`，服务按结构读它。未来 runtime 若隐藏它，注入不可用（`delivered: false`），但持久 inbox 路径照常工作——工具结果会如实告诉调用方走了哪条路径，而不是假装投递成功。

**上限与错误。** 正文按码点计量，超过 `maxTextChars` 直接拒绝（不截断、不发一半）。inbox 单页默认 `inboxLimit`、硬上限 `maxInboxLimit`；offset/limit 必须是非负/正整数。未知目标、给自己发、跨树、广播没有父或没有兄弟、缺少 relation 服务、inbox 坏行，都带明确原因抛出。

## Further Exploration

- [`@new-harness/agent`](../../core/agent/README.md)——`Agent`、`AgentHandle.inject`、注册表与阶段。
- [`@new-harness/agent-relation`](../relation/README.md)——本包信任的单父树。
- [`@new-harness/record`](../../core/record/README.md)——`RecordEventMap` 扩展与 `agent/message` 审计事件。
- [`@new-harness/tools`](../../core/tools/README.md)——三个工具挂载进的注册表。

## Model Experience

### What the model sees

三个工具。`agent_send`/`agent_broadcast` 报告每个收件方的 `delivered`/`recorded`；`agent_inbox` 显示 offset、total 与消息正文。消息还会以 `[agent message] from=… to=… kind=… id=…` 前缀出现在 pre-step 注入里，模型能把它和用户输入区分开。工具拒绝伪造 `from`：调用方永远是工具所在那一轮的 agent。

### Token effect

send/broadcast 每个收件方一行；inbox 一页最多 `maxInboxLimit` 条、每条受 `maxTextChars` 限制；注入在下一步只多一段消息正文加一行头。

### KV Cache effect

本身没有；注入按正常方式改变下一步请求组装出的消息（loop 把它加在最后一条 user 消息之前）。

## Known Limitations and Deferred Work

- **两个存储、不去重。** 同一段文本同时存在于持久 inbox journal 与 `agent/message` record 事件里；没有压缩、保留策略或逐 agent 配额，journal 会一直长到手动清理。
- **record 镜像依赖有 session 的 agent。** 没有自己 session 的子 agent 写进最近的祖先 record；整棵树都没有绑定 session 时什么都不记（`recorded: false`），尽管 inbox 仍持久。
- **注入可能排队但永不被消费。** `delivered: true` 表示「下一步之前已入队」；收件方在那之前被销毁或取消，注入就被丢弃，但 inbox 里仍有消息。
- **没有模型侧的至少一次投递或确认。** 没有 ack、重发或未读标记；读状态只是调用方的 offset，从不拉取也不再 step 的 agent 就是看不到新消息。
- **handle 可达性是 runtime 细节。** 注入依赖 runtime 在 `Agent` 对象上暴露 `handle`；这一点变化时消息仍会持久、仍可读，但不再推送。
- **广播只有一层兄弟。** 不做祖先/后代扇出、不支持显式收件人列表、没有命名分组、重复广播不去重。
- **不唤醒、没有事件。** 消息不会开启一轮；除持久化的 record 行外没有 UI 通知事件。
- **只有文本。** 没有附件、图片、结构化负载或加密；journal 是 harness home 下的本地明文文件。
- **offset 是每个 journal 的索引。** 删除或编辑 journal 会改变 offset；没有稳定游标 token。
- **一个 context 只挂一次。** 挂两次会重复注册 `agentMessages`。

## Dev Note

`tests/messaging.spec.ts` 用真实 `AgentRegistry`、`AgentRelationRegistry`、`ToolRegistry`、`RecordStore`、`SessionPersistence` 与临时目录，加一个从不取输入的假 driver。假 driver 让测试能在完全不调用模型的情况下断言注入被排队（且只被取走一次）：没有 `take()`、phase 保持 `idle`、没有 `agent/inbox` 事件。测试覆盖父/子/兄弟点对点、跨树/未知/给自己拒绝、只发给同父兄弟的广播与共享 `broadcastId`、inbox offset 幂等与单页上限、文本上限、record 审计事件（以及 `deriveMessages()` 仍为空）、释放第一个 context 后用同一 home 重挂读持久 inbox，以及工具层从上下文解析 `from`、忽略伪造值。

本包刻意不改 `@new-harness/agent` 与 `@new-harness/loop`：pre-step 注入用的就是既有的 `AgentHandle.inject` 契约，record 事件是接口合并，所以能力是在 runtime 之上组合出来的，而不是在 runtime 里再加一条投递路径。
