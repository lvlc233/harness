---
description: "基础组装入口：按 profile 选择加载 bundle、用 compose 给行打补丁，打开或恢复 JSONL 会话，创建一个可对话的 agent，返回 context、agent、record、session id、home、provider 与 compose 诊断、遥测、插件与 dispose()。"
kind: "package-reference"
---

# @new-harness/base

[English](README.md) | 中文

## Summary

`@new-harness/base` 是所有入口共享的入口。`createHarness(options)` 先按 profile 选出的 bundle（`options.profile.bundles`，缺省就是同样这三组有序 bundle——`@new-harness/bundle-core` 管服务与会话/provider 解析、`@new-harness/bundle-tools` 管文件/搜索/git/shell/mcp/lsp/web/skill 工具与 sandbox、`@new-harness/bundle-host` 管环境、subagent、遥测、system prompt、插件、压缩）加载行，应用 profile 的 `compose` 覆盖，再打开或恢复 JSONL 会话，创建一个绑定该 record 与模型路由的 agent，并挂上会话之后的行（标题、feedback、schedule、goal）。返回 context、agent handle、record、session id、home、provider 配置诊断 `llmWarnings`、compose 诊断 `composeWarnings`、遥测、插件结果与 `dispose()`。返回的 harness 还带 `modelSelection` 快照与 `selectModel()`：切换写进会话头，并从下一次模型请求生效。`composeHarness(ctx, options)` 是同一套组装但不打开会话、不建 agent；`DEFAULT_ROUTE` 从 core bundle 再导出。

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
import { createHarness } from '@new-harness/base'

const harness = await createHarness({ resume: true })
harness.agent.send({ content: 'hello' })
await harness.agent.whenIdle()
console.log(harness.record.deriveMessages().at(-1))
console.log(harness.llmWarnings) // <home>/llm.json 缺失或完全合法时为 []
console.log(harness.composeWarnings) // 除非某条 compose 覆盖被忽略，否则为 []

console.log(harness.modelSelection) // { provider, model, reasoningEffort? } 的当前快照
await harness.selectModel({ provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'low' })
harness.agent.send({ content: 'use the new model' }) // 下一次请求开始用新选择

console.log(harness.planning) // 计划是否激活（会话级状态，resume/fork 保留）
await harness.setPlanning(true) // 下一次请求的系统提示词多一段计划策略；工具目录不变
await harness.setPlanning(false)

console.log(harness.budget) // undefined 或 { maxInputTokens?, maxOutputTokens?, maxTotalTokens }
console.log(harness.budgetUsage) // { inputTokens, outputTokens, totalTokens }，来自已记录 usage
await harness.setBudget({ maxTotalTokens: 100_000 }) // 写回会话头；下一次预算检查生效
await harness.setBudget(undefined) // 清除预算

// 手动压缩：只在空闲时执行，且不受 token 阈值门约束。`busy` 表示 agent 不在
// 空闲态；`nothing`/`nothing-to-compact` 表示没有可安全替换的跨度；服务级失败以
// `CompactionError` 抛出，入口不吞。
console.log(await harness.compactNow())

await harness.dispose()
```

计划退出要经人评审：`Harness` 本身不弹窗，入口通过 `reviewPlan` 选项提供通道（CLI 用终端提问，Web 用审批弹层）。没有通道时 `exit_plan` 失败关闭。

选项：

- `profile`——`loadProfile(home, name)` 得到的 `ResolvedProfile`：`bundles` 选择加载哪些 bundle 包（空或缺省即 core → tools → host），`compose` 给它们的行打补丁（`disabled`、整行 `config`、`insert.before/after`）；被补的行在 `mount()` 里读它的 `config`（`compose` 的 config 压过对应选项，没写的字段回落到选项），应用不了的条目进 `composeWarnings`，不抛错；
- `cwd`——文件工具的工作目录，默认 `process.cwd()`；
- `home`——harness home，默认 `HARNESS_HOME` 或 `<cwd>/.harness`；provider 配置从这里读 `<home>/llm.json`；
- `mode`——Agent 模式 id。`<home>/modes/<id>.md` 同名文件覆盖内置模式；内置有 `chat`（单次推理、无工具）、`react`（工具循环，缺省）与 `plan-execute`（单次计划阶段 → 工具循环执行阶段）。模式只声明能力类型、组织方式与策略，从不出现 provider、模型名或工具名。未知 id 与所选模式的坏文件在启动时失败；
- `route`——`{ provider, model }`，默认 `deepseek/deepseek-chat`；
- `generation`——显式 `{ reasoningEffort?, maxTokens?, temperature?, stop? }`，作为 loop 的 `controls` 传下去；`prepareCall()` 把它垫在 `llm.json` provider 默认与模型元数据之上。`stop` 没有默认层，只有调用方设了才传；
- `apiKey`——传给 DeepSeek，默认读 `DEEPSEEK_API_KEY`；
- `openaiApiKey`、`openaiBaseUrl`、`anthropicApiKey`——内置 provider 的显式密钥与端点；优先于环境变量和 `llm.json`；
- `sessionId`——打开该会话（不存在时新建，除非同时设了 `resume`）；
- `resume`——没有 `sessionId` 时恢复最近会话；
- `systemPrompt`——替换默认 system section；
- `title`——可选的会话显示标题，写入会话元数据；
- `instructions`——读取 cwd 及祖先的 `AGENTS.md`，默认 `true`；
- `sandbox`——`true` 用本地策略门，`'windows-low'` 用 Windows 低完整性 shell/job 命令，`false` 关闭；MCP/LSP/插件不受限；
- `environment`——注入时间/时区/目录/平台，默认 `true`；
- `skills`——加载 `<home>/skills`，默认 `true`；
- `mcp`——启动 `<home>/mcp.json` 的服务器，默认 `true`；
- `lsp`——启动 `<home>/lsp.json` 的语言服务器，默认 `true`；
- `memory`——注册 memory 工具，默认 `true`；
- `sessionTools`——注册 `session_search`/`session_list`，默认 `true`；
- `guard`——安装在注册表上的 `ToolGuard`（只读工具、allow/deny）；

- `budget`——会话 token 预算 `{ maxInputTokens?, maxOutputTokens?, maxTotalTokens }`（`maxTotalTokens` 必填）。会话累计语义：所有已记录的 `assistant/attempt` usage 都计入（成功、失败、取消的尝试一样算），resume 时按 record 重建累计，只有严格大于上限才失败。显式传入会写回会话头；省略则沿用会话头里的旧预算。越过上限的轮以 `budget exceeded: <分量> <used>/<limit>` 失败，不再发请求或执行工具；

- `telemetry`——把本地遥测追加到 `<home>/telemetry.jsonl`，默认 `false`；
- `subagents`——挂 `delegate` 与 subagent 运行时，默认 `true`；
- `team`——挂 `team`/`workflow` 工具，默认 `true`；
- `schedule`——挂 `schedule_create`，默认 `true`；
- `feedback`——挂 `feedback`，默认 `true`；
- `goal`——挂 goal 工具，默认 `true`；
- `plugins`——加载 `<home>/plugins/*.mjs`，默认 `true`；
- `search`——可选 web 搜索后端；没有时不注册 `web_search`；
- `ask`——可选的人工提问实现；没有时不注册 `ask_user`；
- `approve`——审批回调；作为 `ctx.approval` provider 被 shell 与 jobs 使用；
- `reviewPlan`——计划评审通道 `(request: { plan }) => Promise<{ approved, feedback? }>`；`exit_plan` 只通过它退出计划。省略时工具失败关闭。Web 入口把它接到审批弹层，CLI 接到终端提问；
- `llmFactory`——整体替换 provider 工厂：只注册 `route.provider`，不挂内置 provider，匹配的 `llm.json` 条目仍然 apply（测试、其它后端）。

更底层的入口：

`resolveHarnessOptions()` 是优先级合并的唯一位置，五个入口都调它：profile `rows` → `settings.json` → 显式输入。`settings` 是可选层——`chat`/`run`/`tui` 会传，Web 与 SDK/headless 不读 `settings.json`。`assembleHarnessOptions(options)` 对已经是 `HarnessOptions` 形状的输入（Web host options，或 `createHarness({ profile })` 本身）再合成一遍——`createHarness({ profile })` 因此会按 profile 的 `rows` 补能力开关，入口解析好的选项再传一次也幂等。

```text
import { Context } from 'cordis'
import { composeHarness } from '@new-harness/base'

const ctx = new Context()
const composed = await composeHarness(ctx, { cwd, home })
// 行已挂好，但还没打开会话
console.log(composed.route, composed.llmWarnings, composed.plugins)
console.log(composed.sessionRows) // 已经过 profile.compose 打补丁
```

## Understand the implementation

`composeHarness()` 先建一份共享输入（`options`、解析后的 `cwd`/`home`、可变 `state` 袋），再确定 bundle 名——`options.profile.bundles` 非空时用它，否则用 `DEFAULT_BUNDLE_NAMES`（`@new-harness/bundle-core`、`@new-harness/bundle-tools`、`@new-harness/bundle-host`）——用 `loadBundles()` 加载，按这个顺序把 `rows`/`sessionRows` 用 `resolveComposeRows(bundles, options.profile.compose)` 展开并打补丁，最后一次 `applyRows()` 挂载。不传 profile 时这就是原来的 `core.rows` → `tools.rows` → `host.rows` 顺序，三组行之间没有重复 id，所以逐行等价。core 里的 `session` 行把要打开的会话 id、模型路由与 Agent 模式解析进 `state`，审批与工具策略才读得到它们。provider、prompt section、插件与压缩服务都在 agent 之前挂好，所以它们在“会话之前”的列表里。profile 若不含 host bundle 就没有 `compaction` 行，`ctx.compaction` 缺席，自动与手动压缩都不发生。

组装完成后，`createHarness()` 先跑 loop 自己的 `assertModeCapabilities()`，让声明为 `required`、且有运行时 service 的能力（`model`、`tools`、`attachments`、`approval`、`sandbox`）在启动时失败关闭；再打开会话（`sessionId`、`resume` 时最近一个、否则新 id；`resume` 加显式 `sessionId` 时文件必须已存在），恢复出的会话头缺 `mode` 直接报错，新建会话时写入 provider/model/mode 元数据（入口显式指定的 `mode` 也会写回已有会话），创建 agent 时带上解析出的模式、把它的 `prompt` 作为 loop 绑定额外 system 文本（不传压缩绑定：压缩是 loop 事件上的服务），并把它建在 harness 根域下（`agents.create({ domain: harnessScope })`，根域由 `createScope(ctx, 'harness')` 建立）——每个 agent 的域都挂在同一个根下，因此继承根域的工具层；最后用带 opened 与 agent handle 的输入应用组装出的 `sessionRows`（标题、feedback、schedule、goal——bundle 与覆盖之后剩下哪些就挂哪些）。

恢复已有会话时，会话头里的 provider/model 是可恢复的模型选择、`mode` 是可恢复的模式：入口显式 `route` / `mode` 在场时以入口为准，否则用会话头里的值。当前格式的会话一定带 `mode`；缺了直接启动失败，不回落到 `react`。`createHarness()` 再把 `{ provider, model, reasoningEffort? }` 这个**可变对象**作为 `selection` 放进 loop 绑定。loop 每次构造请求前重读它，所以 `selectModel()` 原地更新即可让下一次请求换模型；它先写会话头，写失败时不改内存里的选择。正在流式执行的请求已经用启动时的选择构造好请求，不受切换影响。

计划走同一个「组装层持有状态、入口提供能力」的形状：core 的 `planning` 行创建 `ctx.planning`，`createHarness()` 在会话打开后调用 `attach(sessionId, 会话头恢复出的状态 ?? (mode.policies.planning === true))`，把 `reviewPlan` 回调接进服务和 `exit_plan` 工具。会话头里用户写过的值（`plan: true` / `plan: false`）优先；从未写过 `plan` 时由模式的 `policies.planning` 决定初始状态。当前没有内置模式默认种计划：`plan-execute` 用 sequence 表达计划，不靠会话策略。计划策略要求模型能调 `exit_plan`，所以没有任何 `tool-loop` 阶段的模式（例如 `chat`）上 `setPlanning(true)`、或从会话头恢复出 `plan: true`，都明确失败。`Harness.planning` / `setPlanning()` 是它的公开门面；切换先写会话头，再注册/撤销 `plan-policy` 段，所以下一次请求就按新状态组装。`profile` 删掉 `planning` 行时 `ctx.get('planning')` 缺席，getter 恒为 false、`setPlanning()` 明确报错。

排队与 steering 是两条不同的路径。`Harness.queueMessage()` 把消息放进 `SessionInbox`（本进程内存里的 FIFO）：当前轮结束后按入队顺序投递，失败或取消不吞队，后面继续跑；失败的那一轮在历史里有自己的 `turn/end` outcome，宿主 stderr 还会补一条投递失败日志。`queuedMessages()` / `removeQueuedMessage()` 供入口列出与删除尚未执行的消息。队列没有 header、没有 record 条目，`dispose()` 时清空，resume 不恢复——消息真正执行时才以 `user/message`（source `queue`）进入记录。`Harness.steerMessage()` 委托 `ctx.agentLoop.steer()`：只注入正在运行的当前轮，没有进行中的轮时返回 false；它不新开轮，消息以 source `steer` 落进当前轮记录。

`dispose()` 先销毁 agent，再显式 `await ctx.sessionPersistence.flush()`，最后 `ctx.fiber.dispose()`。行清理与服务拆除走这条 fiber 级联，按挂载逆序执行；持久化 flush 在级联之前落盘，promise resolve 时会话文件已经完整。排队在销毁 agent 之前清空，队列里的消息不会在 shutdown 时被补发。

持久化后端的 `flush()` 同时是 loop 的检查点屏障：模型请求前、顶层工具正文前、下一步前都会等它落盘，失败即失败关闭；恢复时后端会补悬空工具调用的未知结果。这些行为由 loop 与 persistence 包实现，`createHarness()` 只负责把两者挂在一起。

## Further Exploration

- [`@new-harness/bundle-core`](../core/README.md)——服务、会话解析、provider 与 `<home>/llm.json`。
- [`@new-harness/bundle-tools`](../tools/README.md)——能力行。
- [`@new-harness/bundle-host`](../host/README.md)——环境、present 目录、subagent、prompt、插件、压缩、会话之后的工具。
- [`@new-harness/profile`](../../boot/profile/README.md)——`RowMount`、`applyRows`、`loadBundles`、`resolveComposeRows`。
- [`@new-harness/loop`](../../agent/loop/README.md)——跑轮次的 driver。
- [`@new-harness/mode`](../../agent/mode/README.md)——能力组织契约、内置模式与 `<home>/modes/<id>.md`。
- [`@new-harness/session-persistence-jsonl`](../../session/persistence-jsonl/README.md)——会话文件。
- [`@new-harness/llm-deepseek`](../../llm/deepseek/README.md)、[`@new-harness/llm-openai`](../../llm/openai/README.md)、[`@new-harness/llm-anthropic`](../../llm/anthropic/README.md)——core bundle 挂载的 provider 描述符。
- [`@new-harness/compaction`](../../compaction/compaction/README.md)——`Harness.compactNow()` 背后的 `ctx.compaction` 服务。

## Model Experience

### What the model sees

一个 system section、环境块、最近一层 `AGENTS.md` 链、恢复的历史、模式 `prompt`（追加在组装出的 system 文本之后），以及组织方式允许的工具 schema（`single` 不声明任何工具）。provider 配置永不进入 prompt：它只选端点、密钥变量名与目录元数据。

### Token effect

system section、环境块、指令、对话历史与工具 schema 每一步都发；文件工具结果作为 tool 消息追加。关掉工具行就去掉对应 schema。

### KV Cache effect

稳定的 system section 与前缀可以复用 provider 侧缓存；环境时间行与新工具结果追加在尾部。

## Known Limitations

- **一个 harness 一个主 agent。** subagent 与 team 可以在运行时起，但 context 里只有一份主 agent handle。
- **行顺序由 profile 决定。** 缺省是 core → tools → host；`profile.bundles` 可以重排或整包去掉，`compose` 可以删行、挪行。破坏文档化依赖的重排（provider 挪到消费者之后）会在挂载时失败——只有 `subagents` → `delegate`/`team` 这条级联在代码里强制。
- **compose 不能新增行。** `compose` 只能改 bundle 已导出的行；新行要由导出它的 bundle 提供。
- **会话之后的行依赖入口。** `title`/`feedback`/`schedule`/`goal` 由 `createHarness()` 挂；只调 `composeHarness()` 不会挂它们。
- **不能重配置。** `createHarness()` 每进程/会话跑一次；`llm.json`、skills、MCP 服务器与插件都没有热重载。
- **sandbox 是策略或写限制。** `sandbox-local` 是命令禁用表；`windows-low` 限制写但不限读与网络。文件工具守住工作目录边界；shell 只有在审批钩子放行且 `sandbox.prepare()` 接受 cwd/命令之后才执行。
- **内置 provider 集合固定。** DeepSeek、Anthropic 与一个 OpenAI 兼容 provider；换厂商要 `llmFactory` 或新适配器。
- **provider 配置坏了也不阻断启动。** 所有诊断都是 `llmWarnings` 上的 warning；校验失败的 provider 保持 `configured: false` 直到下次 configure 成功。
- **切换只写会话头，不追加事件。** `selectModel()` 更新会话头的 provider/model/reasoningEffort 并原地改内存选择；切换之前的 `request/header` 保留旧路由，所以日志仍能说明每一步实际用的模型。它不校验 provider 是否已配置或模型是否在目录里——那在调用时由 `ctx.llm` 报错。入口/配置面显式给出 `route` 时，恢复的会话以显式 route 为准，不沿用旧的会话选择。
- **计划需要 `tool-loop` 阶段。** 策略要求模型调 `exit_plan`，所以在只有 `single` 的模式上 `setPlanning(true)`（或从会话头恢复出 `plan: true`）直接失败，而不是发出一条执行不了的策略。`setPlanning()` 只写会话头的 `plan` 并注册/撤销提示词段，不改变工具目录；`planning` 行被 profile 删掉时明确报错而不是静默成功。
- **模式能力检查只有一份实现。** `@new-harness/loop` 的 `assertModeCapabilities()` 在启动与每轮各查一次有运行时 service 的 `required` 能力（`model`、`tools`、`attachments`、`approval`、`sandbox`）；`memory`、`skills`、`mcp` 只有声明，由宿主行决定可用性。未知模式 id 与坏模式文件都是错误，不会静默回落。
- **预算是用量门，不是请求大小限制器。** 它只统计 provider 报的 `usage`，所以不报 usage 的 provider 无法被约束；它从不截断历史或估算提示词 token。累计恰好等于上限仍放行，只有严格超过才失败。它不考虑成本/货币；`budgetUsage` 从恢复出的前缀开始累计，因此 fork 会继承前缀用量。
- **`setBudget()` 只写会话头。** 正在跑的 step 保留已经构造好的请求；新上限从下一次检查生效，已经超预算的会话在下一 step 就被拒绝。`budgetUsage` 每次读取都是新快照，计数值本身活在 loop 绑定里。

## Dev Note

这个包现在刻意很薄：它拥有 `HarnessOptions`、`Harness`、bundle 选择、compose 应用、开会话、建 agent 与 dispose。以前内联挂载的东西都在三个 bundle 里；`providers.ts` 与 `llm-config.ts` 已搬进 `@new-harness/bundle-core`。

`tests/base.spec.ts` 端到端覆盖组装行为（默认等价性的检查）。`tests/mode.spec.ts` 覆盖模式路径：缺省 `react`、`chat` 无工具面、同名模式文件覆盖内置、`mode` 写进会话头并在 resume 时恢复、`plan-execute` 的计划默认，以及未知模式、坏文件与能力缺失的失败关闭。`tests/profile-compose.spec.ts` 补 profile 路径：只装 core 也必须能跑完一轮、`compose` 关掉 `web`/`subagents`、以及 `insert.before` 把 `todo` 与 `tool-fs` 的工具 schema 顺序翻过来。`tests/row-config.spec.ts` 端到端覆盖 config 缝：`compose` 给 `sandbox`/`compaction`/`memory`/`goal` 的 config 改变挂载结果、坏的 compaction config 在挂载期失败、缺字段回落到 `HarnessOptions`、完全不写行 config 时工具集合与默认一致。`tests/compaction-integration.spec.ts` 是接线级端到端：脚本化 provider 走真实 harness，压力路径在 `loop/before-step` 写检查点（下一步请求折叠它并变短），溢出路径在第一次 `CONTEXT_WINDOW` 之后写检查点（loop 重试、本轮完成）；两条都用 `replayRequests()` 把每个实发请求逐字段重建。`tests/llm-config.spec.ts` 用临时目录与假 descriptor 覆盖 `<home>/llm.json` 的解析、warning 路径与 apply 语义，不需要 key 也不联网。`new-harness providers --json` 打印 provider 列表、发现缓存与 warning；`--refresh` 会先向各端点要一次模型列表。
