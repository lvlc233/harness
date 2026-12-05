---
description: "宿主集成行：环境上下文、subagent/team 工具、遥测、system prompt 与 AGENTS.md section、插件宿主、历史压缩，以及开会话之后的标题/feedback/schedule/goal 行。"
kind: "package-reference"
---

# @new-harness/bundle-host

[English](README.md) | 中文

## Summary

`@new-harness/bundle-host` 导出两串有序行。`rows` 挂不需要已打开会话的宿主集成：环境 hook（`Current time`、`Working directory`、平台）、`SubagentRuntime` 与本地 provider、`delegate` 工具、`team`/`workflow_steps` 工具、本地遥测、`harness` system prompt section（preset、显式 `systemPrompt` 或内置默认）、最近一层 `AGENTS.md` 链组成的第二个 section、`<home>/plugins/*.mjs` 插件宿主，以及给 agent driver 用的历史压缩函数。`sessionRows` 挂只有入口开完会话、建完 agent 之后才存在的东西：会话标题（显式或自动派生）与 `feedback`、`schedule_create`、goal 工具。`profileBundle`（`{ id: "@new-harness/bundle-host", rows, sessionRows }`）把两串行一起包给 `loadBundles()`。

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
import { rows, sessionRows } from '@new-harness/bundle-host'

const ctx = new Context()
await applyRows(ctx, rows, input)        // BaseComposeInput；需要 core 的 session 行产出的 state.route/preset
// 入口：persistence.open()、ctx.agents.create()
await applyRows(ctx, sessionRows, { ...input, opened, agent })
```

`rows`、挂载顺序与各自的开关（这些开关行也接受 `compose` 行 `config` 里的同名字段，见表格下方）：

| 行 id | 挂载什么 | 关闭方式 |
|---|---|---|
| `environment` | 每次组装都追加时间/时区/目录/平台的 hook | `environment: false` 或行 `config: { "enabled": false }` |
| `subagents` | `SubagentRuntime` 与本地 provider（route、home、cwd、preset `maxSteps`） | `subagents: false` 或行 `config: { "enabled": false }` |
| `delegate` | `delegate` 工具 | `subagents: false` |
| `team` | `team` 与 `workflow_steps` 工具（脚本式 `workflow` 由 tools bundle 挂载） | `subagents: false` 或 `team: false` 或行 `config: { "enabled": false }` |
| `telemetry` | `<home>/telemetry.jsonl` 的本地遥测 | `telemetry` 不是 `true`，或行 `config: { "enabled": false }` |
| `system-prompt` | `harness` context section（preset 正文、`systemPrompt` 或内置默认） | 总是开；正文走行 `config: { "text": "..." }` |
| `project-instructions` | 最近一层 `AGENTS.md` 链作为 `project-instructions` section | `instructions: false` 或行 `config: { "enabled": false }` |
| `plugins` | `<home>/plugins/*.mjs` 模块 | `plugins: false` 或行 `config: { "enabled": false }` |
| `compaction` | `state.compact` 里的压缩函数（`basic` 裁剪或 `summary` 模型调用） | 总是开；压缩策略/预算走 `compaction`/`maxHistoryChars` 或行 `config: { "strategy", "maxHistoryChars" }` |

读 config 的行都声明了 `configSchema`：布尔行收 `{ "enabled"?: boolean }`（`telemetry` 的缺省是 `false`），`system-prompt` 收 `{ "text"?: string }`，`compaction` 收 `{ "strategy"?: "basic" | "summary", "maxHistoryChars"?: 整数 }`。行 config 压过对应选项，没写的字段回落到 `input.options`，所以不写 config 的 profile 行为与之前完全一致。`system-prompt` 的优先级是 preset 正文 → 行 `config.text` → `options.systemPrompt` → 内置默认。

`sessionRows`、挂载顺序：

| 行 id | 挂载什么 | 关闭方式 |
|---|---|---|
| `session-title` | 显式写入标题，或首条 user 消息的自动标题监听 | 给了 `title` 就是显式写入 |
| `feedback` | 写 `<home>/feedback.jsonl` 的 `feedback` 工具 | `feedback: false` 或行 `config: { "enabled": false }` |
| `schedule` | 绑定已建 agent 的 `schedule_create` | `schedule: false` 或行 `config: { "enabled": false }` |
| `goal` | 绑定 `<home>` 的 goal 工具 | `goal: false` 或行 `config: { "enabled": false }` |

## Understand the implementation

`delegate` 与 `team` 还通过 `state.subagents` 依赖 `subagents` 行：`subagents` 行记下运行时是否真的挂上，这两个工具行在没挂时直接退出。这样 `compose` 删掉 `subagents` 行时，不会留下一个调用不到 `ctx.subagents` 的 `delegate`。拆成两个列表不是风格问题：`watchAutoTitle` 要已打开的 record，`feedback` 要 session id，`schedule_create` 要 agent handle，所以这几行不可能在 `ctx.sessionPersistence.open()` 与 `ctx.agents.create()` 之前挂。`rows` 里的行只登记 hook、监听、工具与 context section，loop 在组装请求时才读它们，因此整批排在 core 与 tools 之后行为不变。

与旧的单函数 `createHarness` 相比，host 批内顺序保留（`environment → subagents → delegate → team → telemetry → system-prompt → project-instructions → plugins → compaction`）。`environment`（旧位置在 agent 服务之前）与 `plugins`（旧位置在 web/sandbox/shell 之前）的相对位置变了，因为 bundle 固定按 core → tools → host 应用；这两行都不依赖先挂。

压缩是“值”不是挂载：行把函数写进 `state.compact`，入口在建 agent 时作为 driver 的 `compact` 传下去。`basic` 用 `compactMessages` 裁剪；`summary` 用 `createSummarizingCompactor`，对旧前缀发一次模型请求，失败时回落到裁剪。它的行 config 与布尔行同一读法：`config.strategy` / `config.maxHistoryChars` 压过 `options.compaction` / `options.maxHistoryChars`，缺字段回落选项（预算缺省 24_000）。

自动标题尽力而为：监听 record 上第一条 `user/message`，派生单行标题并写会话元数据；显式给了 `title` 就完全跳过监听。

## Further Exploration

- [`@new-harness/base`](../base/README.md)——应用 `rows`、开会话、建 agent，再应用 `sessionRows`。
- [`@new-harness/bundle-core`](../core/README.md)——服务、路由/preset 解析与 provider。
- [`@new-harness/bundle-tools`](../tools/README.md)——能力行。
- [`@new-harness/subagent`](../../agent/subagent/README.md)、[`@new-harness/tool-subagent`](../../agent/tool-subagent/README.md)、[`@new-harness/tool-team`](../../agent/tool-team/README.md)——委派层。
- [`@new-harness/plugin`](../../plugin/plugin/README.md)——插件发现与生命周期。
- [`@new-harness/session-title`](../../session/title/README.md)——自动标题派生。
- [`@new-harness/compaction-basic`](../../compaction/basic/README.md) 与 [`@new-harness/compaction-summary`](../../compaction/summary/README.md)——两种压缩策略。

## Model Experience

### What the model sees

`harness` 那句（几句）话、环境块、最近一层 `AGENTS.md` 正文，以及 `delegate`/`team`/`workflow_steps`/`feedback`/`schedule_create`/goal 的工具 schema；脚本式 `workflow` 的 schema 来自 tools bundle。preset 生效时它的正文替换默认 `harness` section。

### Token effect

每次组装都追加环境块，所以时间行每请求都在变。`AGENTS.md` 把全文加进 system prompt；关掉 `instructions` 就去掉它。`delegate`/`team`/`workflow_steps` 只在 subagent 启用时增加工具 schema；脚本式 `workflow` 来自 tools bundle。

### KV Cache effect

环境块随时间变化，system prompt 尾部不稳定；`harness` section 与 `AGENTS.md` section 是稳定的，前缀可以继续复用。

## Known Limitations and Deferred Work

- **两个列表而不是一个。** `sessionRows` 存在的原因是行契约给每行同一份输入，而这四行需要已打开的会话/agent；并成一个列表就得在行里断言或用懒句柄。
- **每轮重写环境块。** 时间行让 system prompt 不可能完全稳定；这是 hook 设计的代价（`@new-harness/environment-context` 里有解释）。
- **prompt section 不能撤。** `system-prompt` 注册 `harness` section 后没有“去掉它”的选项；preset 关闭时回落到默认正文。
- **标题尽力而为。** 自动标题只取第一条 user 消息，不重新生成，也不阻塞轮次。
- **插件在工具之后加载。** 插件拿到的是完整挂好的 context；若某个插件假设自己的工具先于 shell 工具注册，就得自己处理顺序。
- **没有热重载。** `rows` 每次组装只跑一次。

## Dev Note

行是按旧 `@new-harness/base` 的分支逐个搬出来的，压缩与默认 prompt 的文本随行一起搬走，base 不再持有 prompt 文本或压缩策略。`state.compact` 是唯一不是挂载的行产出，所以 `composeHarness()` 在建 agent 前会检查它在。
