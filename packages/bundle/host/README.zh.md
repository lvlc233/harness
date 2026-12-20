---
description: "宿主集成行：环境上下文、subagent/team 工具、遥测、system prompt 与 AGENTS.md section、插件宿主、历史压缩，以及开会话之后的标题/feedback/schedule/goal 行。"
kind: "package-reference"
---

# @new-harness/bundle-host

[English](README.md) | 中文

## Summary

`@new-harness/bundle-host` 导出两串有序行。`rows` 挂载环境与 `present` 的 hook、`SubagentRuntime` 与本地 provider、`delegate` 和 `team` 工具、本地遥测、`harness` 系统提示词段、最近一层 `AGENTS.md` 链、`<home>/plugins` 插件包宿主和 `ctx.compaction` 压缩服务。开会话并创建 agent 之后，`sessionRows` 挂载会话标题与 `feedback`、`schedule_create`、goal 工具。`profileBundle` 把两串行一起包给 `loadBundles()`。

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

```text
import { Context } from 'cordis'
import { applyRows } from '@new-harness/profile'
import { rows, sessionRows } from '@new-harness/bundle-host'

const ctx = new Context()
await applyRows(ctx, rows, input)        // BaseComposeInput；需要 core 的 session 行产出的 state.route
// 入口：persistence.open()、ctx.agents.create()
await applyRows(ctx, sessionRows, { ...input, opened, agent })
```

`rows`、挂载顺序与各自的开关（这些开关行也接受 `compose` 行 `config` 里的同名字段，见表格下方）：

| 行 id | 挂载什么 | 关闭方式 |
|---|---|---|
| `environment` | 时区、工作目录和平台进系统提示词，当前时间随请求注入 | `environment: false` 或行 `config: { "enabled": false }` |
| `present` | `ctx.present` 校验事件，给所有模式（含 chat）提供状态声明与实时信息 | 默认开启。用行 `config: { "enabled": false }` 关闭 |
| `subagents` | `SubagentRuntime` 与本地 provider（route、home、cwd） | `subagents: false` 或行 `config: { "enabled": false }` |
| `delegate` | `delegate` 工具 | `subagents: false` |
| `team` | `team` 工具（脚本式 `workflow` 由 tools bundle 挂载） | `subagents: false` 或 `team: false` 或行 `config: { "enabled": false }` |
| `telemetry` | `<home>/telemetry.jsonl` 的本地遥测 | `telemetry` 不是 `true`，或行 `config: { "enabled": false }` |
| `system-prompt` | `harness` context section（`systemPrompt` 或内置默认） | 总是开；正文走行 `config: { "text": "..." }` |
| `project-instructions` | 最近一层 `AGENTS.md` 链作为 `project-instructions` section | `instructions: false` 或行 `config: { "enabled": false }` |
| `plugins` | `<home>/plugins/*.mjs` 模块 | `plugins: false` 或行 `config: { "enabled": false }` |
| `compaction` | `ctx.compaction` 服务，接到 `loop/before-step`（压力）与 `loop/context-overflow`（一次恢复机会） | 总是开；配置走行 `config`（缺省 `DEFAULT_HISTORY_BUDGET_TOKENS`） |

读 config 的行都声明了 `configSchema`：布尔行收 `{ "enabled"?: boolean }`（`telemetry` 的缺省是 `false`），`system-prompt` 收 `{ "text"?: string }`，`compaction` 收 `@new-harness/compaction` 导出的 `COMPACTION_CONFIG_SCHEMA`（`boot/profile` 的 catalog 用同一个对象）。行 config 压过对应选项，没写的字段回落到 `input.options`，所以不写 config 的 profile 行为与之前一致。`system-prompt` 的优先级是行 `config.text` → `options.systemPrompt` → 内置默认。

`sessionRows`、挂载顺序：

| 行 id | 挂载什么 | 关闭方式 |
|---|---|---|
| `session-title` | 显式写入标题，或首条 user 消息的自动标题监听 | 给了 `title` 就是显式写入 |
| `feedback` | 写 `<home>/feedback.jsonl` 的 `feedback` 工具 | `feedback: false` 或行 `config: { "enabled": false }` |
| `schedule` | 绑定已建 agent 的 `schedule_create` | `schedule: false` 或行 `config: { "enabled": false }` |
| `goal` | 绑定 `<home>` 的 goal 工具 | `goal: false` 或行 `config: { "enabled": false }` |

## Understand the implementation

`delegate` 与 `team` 还通过 `state.subagents` 依赖 `subagents` 行：`subagents` 行记下运行时是否真的挂上，这两个工具行在没挂时直接退出。这样 `compose` 删掉 `subagents` 行时，不会留下一个调用不到 `ctx.subagents` 的 `delegate`。拆成两个列表不是风格问题：`watchAutoTitle` 要已打开的 record，`feedback` 要 session id，`schedule_create` 要 agent handle，所以这几行不可能在 `ctx.sessionPersistence.open()` 与 `ctx.agents.create()` 之前挂。`rows` 里的行只登记 hook、监听、工具与 context section，loop 在组装请求时才读它们，因此整批排在 core 与 tools 之后行为不变。

`environment` 和 `present` 的 hook 参加同一次[上下文组装](../../core/context/README.zh.md)。两者都把固定声明写进系统提示词，把实时值交给组装草稿的 `dynamic` 字段。

压缩是服务挂载：行构造 `new Compaction(ctx, config, { deriveEntries: deriveMessageEntries, renderMessage: toLlmMessage })`，请求组装、回放与服务共用一份折叠和一份渲染。自动压缩由行订阅的两个 loop 事件驱动：`loop/before-step` 以 `trigger: 'pressure'` 调 `compact()`；`loop/context-overflow` 以 `trigger: 'overflow'` 调一次。溢出监听方在两种「已释放空间」的结果下都返回 `true` 让 loop 重试本步：写了检查点（`applied`），以及只修剪了大 tool 结果、压力已回落到阈值以下（`nothing` / `pruned-enough`）。其余结果返回 `false`，loop 以稳定的上下文窗口文本结束本轮。行自带 config 缺省 `DEFAULT_HISTORY_BUDGET_TOKENS`（`32_000`，由 `@new-harness/compaction` 导出；`boot/profile` 的基线行镜像同一个常量）；`compose` 整行替换，所以写空 `{}` 等于让服务既无预算也无窗口（手动/溢出压缩以 `NO_CAPACITY` 失败）。

自动标题尽力而为：监听 record 上第一条 `user/message`，派生单行标题并写会话元数据；显式给了 `title` 就完全跳过监听。

## Further Exploration

- [`@new-harness/base`](../base/README.md)——应用 `rows`、开会话、建 agent，再应用 `sessionRows`。
- [`@new-harness/bundle-core`](../core/README.md)——服务、路由解析与 provider。
- [`@new-harness/bundle-tools`](../tools/README.md)——能力行。
- [`@new-harness/subagent`](../../agent/subagent/README.md)、[`@new-harness/tool-subagent`](../../agent/tool-subagent/README.md)、[`@new-harness/tool-team`](../../agent/tool-team/README.md)——委派层。
- [`@new-harness/plugin`](../../plugin/plugin/README.md)——插件发现与生命周期。
- [`@new-harness/session-title`](../../session/title/README.md)——自动标题派生。
- [`@new-harness/compaction`](../../compaction/compaction/README.md)——`ctx.compaction` 服务、检查点/修剪事件与配置 schema。

## Model Experience

### What the model sees

系统提示词包含 `harness`、项目说明、时区、工作目录、平台和 `present` 声明（状态、形态、参数与协议）。一条临时消息 `[Harness context]` 携带当前时间和各状态的内容标记与详情。宿主提供 `delegate`、`team`、`feedback`、`schedule_create` 和 goal 工具的声明。`workflow` 的声明来自 tools bundle。

### Token effect

每个请求只带本次读取的实时值。loop 把它们记入 `request/snapshot` 供回放，历次读数不会在对话历史里累积。关闭 `instructions` 可以去掉 `AGENTS.md` 全文。`delegate` 与 `team` 工具声明依赖 subagent。

### KV Cache effect

时间和状态计数变化时，系统提示词保持不变。更换项目说明或增删状态声明仍会改变提示词前缀。

## Known Limitations

- **两个列表而不是一个。** `sessionRows` 存在的原因是行契约给每行同一份输入，而这四行需要已打开的会话/agent；并成一个列表就得在行里断言或用懒句柄。
- **prompt section 不能撤。** `system-prompt` 注册 `harness` section 后没有“去掉它”的选项。
- **标题尽力而为。** 自动标题只取第一条 user 消息，不重新生成，也不阻塞轮次。
- **插件在工具之后加载。** 插件拿到的是完整挂好的 context；若某个插件假设自己的工具先于 shell 工具注册，就得自己处理顺序。
- **没有热重载。** `rows` 每次组装只跑一次。

## Dev Note

宿主包持有默认提示词和压缩接线。压缩行挂载服务并订阅 loop 事件，loop 无需依赖压缩包。
