---
description: "harness 的 core 行：record/llm/context/tools/scope/agent 服务、JSONL 会话持久化、会话与 preset 解析、审批与工具策略，以及应用 `<home>/llm.json` 的内置 LLM provider。"
kind: "package-reference"
---

# @new-harness/bundle-core

[English](README.md) | 中文

## Summary

`@new-harness/bundle-core` 导出 `rows`：一串有序的 `RowMount<BaseComposeInput>`，装的是所有其它能力都依赖的服务——`RecordStore`、`LlmRegistry`、`ContextRegistry`、`ToolRegistry`、`ScopeRegistry`、`AgentRelationRegistry`、`AgentRegistry`、`AgentLoop`、`SessionPersistence` 与 `LocalAttachmentService`（`ctx.attachments`）；随后解析会话 id、preset 与模型路由，装审批与工具策略，再按描述符挂载 DeepSeek、Anthropic 与 OpenAI 兼容三个 provider，并在其上应用 `<home>/llm.json`（含可选的 `limits` 与 `fallback` 韧性包装）。`DEFAULT_ROUTE`、`registerProviders`、`loadProviderConfig`、`applyProviderConfigs` 也在这里。`profileBundle`（`{ id: "@new-harness/bundle-core", rows }`）是同一串行给 `loadBundles()` 用的包装，profile 可以在 `bundles` 里点这个包。它不挂工具、不注册 system prompt section——那些是 `@new-harness/bundle-tools` 与 `@new-harness/bundle-host` 的事。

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
import { Context } from 'cordis'
import { applyRows } from '@new-harness/profile'
import { DEFAULT_ROUTE, rows } from '@new-harness/bundle-core'

const ctx = new Context()
const input = { options: {}, cwd: process.cwd(), home: '/tmp/home', state: { route: DEFAULT_ROUTE, llmWarnings: [], plugins: [] } }
await applyRows(ctx, rows, input)
console.log(input.state.route)       // 解析出的路由
console.log(input.state.preset)      // 解析出的 preset，或 undefined
console.log(ctx.sessionPersistence)  // 已挂的服务；open() 由入口调用
```

行与挂载顺序：

| 行 id | 挂载 / 解析什么 |
|---|---|
| `records` | `RecordStore`（`ctx.records`） |
| `llm` | `LlmRegistry`（`ctx.llm`） |
| `context` | `ContextRegistry`（`ctx.context`） |
| `tools` | `ToolRegistry`（`ctx.tools`） |
| `scope` | `ScopeRegistry`（`ctx.scopes`） |
| `agent-relation` | `AgentRelationRegistry` |
| `session-persistence` | 读写 `<home>/sessions/` 的 `SessionPersistence` |
| `attachments` | 把图片写到 `<home>/attachments/<sha256>.<ext>` 的 `LocalAttachmentService` |
| `session` | 把 `requestedSession`（`sessionId`，`resume` 时取最近会话）、preset（`options.preset` 或会话存下的 preset）与路由（`options.route`、否则会话头恢复的 provider/model、否则 preset 的、否则 `DEFAULT_ROUTE`）解析进 `state`；恢复出的选择同时写进 `state.sessionModel` |
| `approval` | 按 preset 的 `approval` 规则或 `approve` 回调装 `PolicyApprovalProvider` |
| `tool-policy` | 工具注册表上的 `guard`，preset 要求时再加只读策略 |
| `agent` | `AgentRegistry`（`ctx.agents`） |
| `agent-loop` | `AgentLoop` |
| `plan-mode` | `PlanModeService`（`ctx.planMode`）：清除/注册计划策略段、声明 `exit_plan_mode`；会话打开后由 `createHarness()` 接上 |
| `llm-providers` | 三个描述符、重试/fallback/限流包装与 `<home>/llm.json`；诊断落到 `state.llmWarnings` |

## Understand the implementation

顺序就是依赖顺序，也复现了拆分前 `@new-harness/base` 单函数 `createHarness` 的挂载顺序：先服务，再 scope/relation，再会话持久化，再会话解析，再读解析结果的审批与策略，再 agent 服务，最后 provider。provider 在这个 bundle 里排最后，是因为拆分前它挂在 subagents 之后；subagents 现在归 `@new-harness/bundle-host`，而 provider 只往 `ctx.llm` 里放工厂，先于 host 行挂载不改变任何行为。

`BaseComposeInput` 装入口选项与解析后的 `cwd`/`home`；`ComposeState` 是行在挂载时边填的状态袋。只有两组字段由行解析而不是入口给出：`route`/`preset`/`requestedSession`（`session` 行）与 `llmWarnings`（`llm-providers` 行）。`session` 之后的行都读 `state.preset`，换个顺序会静默改变审批与工具策略。

`session` 不打开会话：它把会话 id 留在 `state.requestedSession`。打开、建 agent、挂“会话之后”的行都是入口（`@new-harness/base`）的事，这样 `composeHarness()` 不依赖 record，Web host 也能自己决定会话何时开始。

`state.sessionModel` 是 `session` 行额外填的字段：恢复一个已有会话、且入口/配置面没有显式 `route` 时，会话头里的 provider/model/reasoningEffort 是比 profile/preset 更具体的一层，`@new-harness/base` 用它建 loop 绑定的可变 `selection`（运行时切换的入口）。显式 `route` 在场时这里留空——本次运行的显式意图优先，旧选择不参与。

### 计划模式（`plan-mode` 行）

计划模式是会话级状态，`PlanModeService` 把它放在**会话头**（`SessionMeta.plan`）而不是新增 record 事件：

- resume 与 fork 都靠 header 折叠出状态，不需要事件投影或回放逻辑；fork 复制 header 字段即可。
- 每一步是否真的生效可以从 `request/snapshot.system` 看到（策略段在不在），所以「下一次请求生效」有日志证据，不必再造一种事件。
- 切换先写会话头、写成功后再改内存状态；写失败时状态不变，调用方拿到错误意味着「没切换」。

激活时服务用 `ctx.context.registerSection()` 注册 `plan-policy` 段（order 30，排在主 system、项目指令与 MCP 段之后），撤销时摘掉那段；`@new-harness/base` 在打开会话后调用 `attach(sessionId, 恢复出的状态)`。这层是**软约束**：它只改系统提示词，不改工具目录——`exit_plan_mode` 在两种状态下都注册，执行时才检查状态。

退出只能经人评审：`HarnessOptions.reviewPlan` 是唯一通道（CLI 用终端提问，Web 用审批弹层，测试注入替身）；没有通道时工具结果明确写 `this host has no plan review channel` 并失败关闭，通道抛错或用户拒绝时工具返回失败结果并保持计划模式——绝不默认批准。拒绝带反馈时反馈文本进入工具结果，所以模型下一步能看到它。计划模式本身不拦截任何工具，需要强制限制时用沙箱与审批策略。

`reviewPlan` 刻意不扩在 approval seam 上：`ctx.approval.decide()` 是命令语义的布尔判定（能不能执行），而计划评审需要计划正文 + 「批准 / 带反馈拒绝」两种结果，且它是产品级交互（一个会话同一时刻只有一个计划模式评审），不是第二个通用审批服务。所以 harness 选项层给一条最小通道，传输仍复用各入口已有的交互（Web 的 approval broker、CLI 的终端），approval seam 不动。

会话头的 `plan` 做形状校验：恢复时不是布尔值直接报错（不按 false 猜，避免计划模式静默丢失），`attach()` 与 `set()` 也做运行时布尔校验。

provider 辅助函数从 `@new-harness/base` 原样搬来。`llm.json` 每次组装只读一次，从不阻断启动，所有问题都是 warning：缺文件是 `({}, [])`，语法错误一条 warning，结构合法但字段写错时保留能用的部分并逐字段 warning。provider 条目也可以带生成参数默认值（`reasoningEffort`、`maxTokens`、`temperature`）；写坏一个值只丢该字段并留 warning，`prepareCall()` 会把这些默认值垫在显式调用参数下面。provider 配置被拒只记 warning，该 provider 保持 `configured: false`，其余照常工作。

`HarnessOptions.generation` 装入口解析出的显式生成参数（CLI flag 覆盖 profile route 行）；`@new-harness/base` 把它作为 `controls` 放进 loop 绑定，loop 每步把它与这里的 provider 默认值合并。

`HarnessOptions.budget` 装可选的会话 token 预算。core 没有预算行：`session` 行用 `normalizeSessionBudget()` 校验恢复出的会话头预算并放进 `state.budget`；`@new-harness/base` 按「显式选项压过会话头」决定生效值、把显式预算写回 `updateMeta()`，再把可变的 limits/used 状态传给 loop。会话头里的坏预算会让恢复直接报错，而不是静默丢掉限制。

`llm.json` 还可以带 `limits`（`{ concurrency?, requestsPerMinute? }`）与 `fallback`（`[{ provider, to, model? }]`），两者都由这里的 `@new-harness/llm-resilience` 应用。`limits` 是全局的：三个内置 provider 共享一份 FIFO 配额，所以 `concurrency: 1` 会串行化跨 provider 的调用，`requestsPerMinute` 满窗时按 60 秒滑动窗口排队、不拒绝。`fallback` 只在主 provider 首事件前失败时切到 `to`；`to` 必须已挂载且与 `provider` 不同，否则整条忽略并留 warning。包装从外到内是「限流 → fallback → 重试 → provider」：一次逻辑调用占一个配额，重试在单次尝试内部进行，重试耗尽后才切换。两个键都可选，不写就不包装。已应用与已忽略的条目都作为 `llmWarnings` 行上报（`llm.json: limits applied (...)`、`llm.json: fallback[0] applied: "deepseek" → "openai"`、`llm.json: fallback[0].to "ghost" is not mounted and was ignored`），因此 `providers [--json]` 不加新字段也能看到它们。

## Further Exploration

- [`@new-harness/base`](../base/README.md)——应用这些行、开会话、建 agent。
- [`@new-harness/bundle-tools`](../tools/README.md)——在这些服务之上挂工具的能力行。
- [`@new-harness/bundle-host`](../host/README.md)——环境、subagent、遥测、prompt、插件、压缩。
- [`@new-harness/profile`](../../boot/profile/README.md)——`RowMount` 与 `applyRows`。
- [`@new-harness/llm`](../../core/llm/README.md)——provider 注册表、目录合并与 `configure()` 校验。
- [`@new-harness/session-persistence-jsonl`](../../session/persistence-jsonl/README.md)——会话文件与元数据。

## Model Experience

### What the model sees

不直接可见：这些行只装服务、解析配置。provider 选择端点、密钥变量名与目录元数据，都在请求之外。

### Token effect

没有。这里不产生工具 schema、prompt section 或消息。

### KV Cache effect

没有。这里选出的路由决定由哪个模型回答，但不改 prompt 文本。

## Known Limitations and Deferred Work

- **行顺序固定。** `rows` 是冻结数组，顺序就是契约；想换顺序的调用方自己组列表。
- **预算是会话头状态，不是一行。** 它靠会话头在 resume/fork 后保留，但没有服务拥有它：`createHarness()` 按 record 重建已用量；profile 也不能换一个预算实现。
- **`session` 行是解析不是打开。** 它做成行，是为了让 preset/路由决策留在已经拥有持久化的 bundle 里，但它不挂任何东西；打开发生在 `@new-harness/base`。
- **一个状态袋。** 行通过写 `ComposeState` 共享结果；在写它的行之前读，只会得到 `undefined` 而不是编译错误。
- **内置 provider 集合固定。** DeepSeek、Anthropic 与一个 OpenAI 兼容 provider；换厂商要 `llmFactory` 或新适配器，`llm.json` 只能配置已挂载的 id。
- **目录不是白名单。** 描述符与 `llm.json` 里都没有的模型 id 仍会原样发给 provider。
- **fallback 只有一层。** 目标按声明顺序尝试，不会使用目标自己的 fallback 链。
- **fallback 目标用启动时的配置快照。** 它们由解析后的 `llm.json` 配置构建；主 provider 读注册表当前配置。
- **对 `@new-harness/base` 有 type-only 依赖。** `BaseComposeInput` 复用 `HarnessOptions`；运行时 import 被擦除，没有运行时环，但两个包互相引用。
- **计划模式只有一档、且是软约束。** 策略段文本固定在 `PLAN_POLICY_SECTION`（v1 不可配置）；工具目录不变，模型仍可调用任意工具——需要硬限制时配 sandbox 与审批规则。
- **切换立即生效，没有 pending 状态。** `set()` 写头后马上改内存状态与策略段；已经构造好的请求不受影响，下一次请求（包括同一轮的下一个 step）就按新状态组装。DSH 的「待生效」只用于退出评审，这里用立即退出代替。
- **评审通道由入口提供。** `reviewPlan` 缺失时 `exit_plan_mode` 失败关闭；Web 没有浏览器连接时挂起到超时并按拒绝处理。
- **计划模式行可被 profile 删除。** `compose` 删掉 `plan-mode` 行后 harness 仍可用：`Harness.planMode` 恒为 false，`setPlanMode()` 明确报错，没有 `exit_plan_mode`。

## Dev Note

拆分组装时，这个包吸收了 `@new-harness/base` 的 `providers.ts` 与 `llm-config.ts`。那个包的 `tests/llm-config.spec.ts` 仍然覆盖配置解析与 apply 语义，`tests/base.spec.ts` 端到端覆盖组装后的行为；本包的 `tests/resilience.spec.ts` 覆盖 `limits`/`fallback` 接线。改行顺序时，同步改上面的表，并复查 `@new-harness/base` 里重复同一串顺序的注释。
