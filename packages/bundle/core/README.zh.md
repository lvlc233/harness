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
| `llm-providers` | 三个描述符、重试/fallback/限流包装与 `<home>/llm.json`；诊断落到 `state.llmWarnings` |

## Understand the implementation

顺序就是依赖顺序，也复现了拆分前 `@new-harness/base` 单函数 `createHarness` 的挂载顺序：先服务，再 scope/relation，再会话持久化，再会话解析，再读解析结果的审批与策略，再 agent 服务，最后 provider。provider 在这个 bundle 里排最后，是因为拆分前它挂在 subagents 之后；subagents 现在归 `@new-harness/bundle-host`，而 provider 只往 `ctx.llm` 里放工厂，先于 host 行挂载不改变任何行为。

`BaseComposeInput` 装入口选项与解析后的 `cwd`/`home`；`ComposeState` 是行在挂载时边填的状态袋。只有两组字段由行解析而不是入口给出：`route`/`preset`/`requestedSession`（`session` 行）与 `llmWarnings`（`llm-providers` 行）。`session` 之后的行都读 `state.preset`，换个顺序会静默改变审批与工具策略。

`session` 不打开会话：它把会话 id 留在 `state.requestedSession`。打开、建 agent、挂“会话之后”的行都是入口（`@new-harness/base`）的事，这样 `composeHarness()` 不依赖 record，Web host 也能自己决定会话何时开始。

`state.sessionModel` 是 `session` 行额外填的字段：恢复一个已有会话、且入口/配置面没有显式 `route` 时，会话头里的 provider/model/reasoningEffort 是比 profile/preset 更具体的一层，`@new-harness/base` 用它建 loop 绑定的可变 `selection`（运行时切换的入口）。显式 `route` 在场时这里留空——本次运行的显式意图优先，旧选择不参与。

provider 辅助函数从 `@new-harness/base` 原样搬来。`llm.json` 每次组装只读一次，从不阻断启动，所有问题都是 warning：缺文件是 `({}, [])`，语法错误一条 warning，结构合法但字段写错时保留能用的部分并逐字段 warning。provider 条目也可以带生成参数默认值（`reasoningEffort`、`maxTokens`、`temperature`）；写坏一个值只丢该字段并留 warning，`prepareCall()` 会把这些默认值垫在显式调用参数下面。provider 配置被拒只记 warning，该 provider 保持 `configured: false`，其余照常工作。

`HarnessOptions.generation` 装入口解析出的显式生成参数（CLI flag 覆盖 profile route 行）；`@new-harness/base` 把它作为 `controls` 放进 loop 绑定，loop 每步把它与这里的 provider 默认值合并。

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
- **`session` 行是解析不是打开。** 它做成行，是为了让 preset/路由决策留在已经拥有持久化的 bundle 里，但它不挂任何东西；打开发生在 `@new-harness/base`。
- **一个状态袋。** 行通过写 `ComposeState` 共享结果；在写它的行之前读，只会得到 `undefined` 而不是编译错误。
- **内置 provider 集合固定。** DeepSeek、Anthropic 与一个 OpenAI 兼容 provider；换厂商要 `llmFactory` 或新适配器，`llm.json` 只能配置已挂载的 id。
- **目录不是白名单。** 描述符与 `llm.json` 里都没有的模型 id 仍会原样发给 provider。
- **fallback 只有一层。** 目标按声明顺序尝试，不会使用目标自己的 fallback 链。
- **fallback 目标用启动时的配置快照。** 它们由解析后的 `llm.json` 配置构建；主 provider 读注册表当前配置。
- **对 `@new-harness/base` 有 type-only 依赖。** `BaseComposeInput` 复用 `HarnessOptions`；运行时 import 被擦除，没有运行时环，但两个包互相引用。

## Dev Note

拆分组装时，这个包吸收了 `@new-harness/base` 的 `providers.ts` 与 `llm-config.ts`。那个包的 `tests/llm-config.spec.ts` 仍然覆盖配置解析与 apply 语义，`tests/base.spec.ts` 端到端覆盖组装后的行为；本包的 `tests/resilience.spec.ts` 覆盖 `limits`/`fallback` 接线。改行顺序时，同步改上面的表，并复查 `@new-harness/base` 里重复同一串顺序的注释。
