---
description: "基础组装入口：应用 core/tools/host 三组行，打开或恢复 JSONL 会话，创建一个可对话的 agent，返回 context、agent、record、session id、home、provider 诊断、遥测、插件与 dispose()。"
kind: "package-reference"
---

# @new-harness/base

[English](README.md) | 中文

## Summary

`@new-harness/base` 是所有入口共享的入口。`createHarness(options)` 依次应用三组有序行——`@new-harness/bundle-core`（服务、会话与 provider 解析）、`@new-harness/bundle-tools`（文件/搜索/git/shell/mcp/lsp/web/skill 工具与 sandbox）、`@new-harness/bundle-host`（环境、subagent、遥测、system prompt、插件、压缩）——再打开或恢复 JSONL 会话，创建一个绑定该 record 与模型路由的 agent，并挂上会话之后的行（标题、feedback、schedule、goal）。返回 context、agent handle、record、session id、home、provider 配置诊断 `llmWarnings`、遥测、插件结果与 `dispose()`。`composeHarness(ctx, options)` 是同一套组装但不打开会话、不建 agent；`DEFAULT_ROUTE` 从 core bundle 再导出。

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
import { createHarness } from '@new-harness/base'

const harness = await createHarness({ resume: true })
harness.agent.send({ content: 'hello' })
await harness.agent.whenIdle()
console.log(harness.record.deriveMessages().at(-1))
console.log(harness.llmWarnings) // <home>/llm.json 缺失或完全合法时为 []

await harness.dispose()
```

选项：

- `cwd`——文件工具的工作目录，默认 `process.cwd()`；
- `home`——harness home，默认 `HARNESS_HOME` 或 `<cwd>/.harness`；provider 配置从这里读 `<home>/llm.json`；
- `route`——`{ provider, model }`，默认 `deepseek/deepseek-chat`；
- `apiKey`——传给 DeepSeek，默认读 `DEEPSEEK_API_KEY`；
- `openaiApiKey`、`openaiBaseUrl`、`anthropicApiKey`——内置 provider 的显式密钥与端点；优先于环境变量和 `llm.json`；
- `retries`——首个流事件前的重试次数，默认 `0`；
- `sessionId`——打开该会话（文件存在则恢复）；
- `resume`——没有 `sessionId` 时恢复最近会话；
- `systemPrompt`——替换默认 system section；
- `title`——可选的会话显示标题，写入会话元数据；
- `instructions`——读取 cwd 及祖先的 `AGENTS.md`，默认 `true`；
- `preset`——`<home>/presets/<name>.md` 的 agent 模式；选择 prompt、可选路由、工具可见性、审批规则、只读与最大步数；
- `sandbox`——`true` 用本地策略门，`'windows-low'` 用 Windows 低完整性 shell/job 命令，`false` 关闭；MCP/LSP/插件不受限；
- `environment`——注入时间/时区/目录/平台，默认 `true`；
- `skills`——加载 `<home>/skills`，默认 `true`；
- `mcp`——启动 `<home>/mcp.json` 的服务器，默认 `true`；
- `lsp`——启动 `<home>/lsp.json` 的语言服务器，默认 `true`；
- `memory`——注册 memory 工具，默认 `true`；
- `sessionTools`——注册 `session_search`/`session_list`，默认 `true`；
- `guard`——安装在注册表上的 `ToolGuard`（只读模式、allow/deny）；
- `maxHistoryChars`——历史压缩预算，默认 `24_000`；
- `compaction`——`basic`（默认）或 `summary`（一次模型调用摘要旧前缀）；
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
- `llmFactory`——整体替换 provider 工厂：只注册 `route.provider`，不挂内置 provider，匹配的 `llm.json` 条目仍然 apply（测试、其它后端）。

更底层的入口：

```text
import { Context } from 'cordis'
import { composeHarness } from '@new-harness/base'

const ctx = new Context()
const composed = await composeHarness(ctx, { cwd, home })
// 行已挂好，但还没打开会话
console.log(composed.route, composed.preset, composed.llmWarnings, composed.compact)
```

## Understand the implementation

`composeHarness()` 先建一份共享输入（`options`、解析后的 `cwd`/`home`、可变 `state` 袋），再按固定顺序应用行：`core.rows` → `tools.rows` → `host.rows`。core 里的 `session` 行把要打开的会话 id、preset 与模型路由解析进 `state`，审批与工具策略才读得到它们。provider、prompt section、插件与压缩函数都在 agent 之前挂好，所以它们在“会话之前”的列表里。

组装完成后，`createHarness()` 打开会话（`sessionId`、`resume` 时最近一个、否则新 id），新建会话时写入 provider/model/preset 元数据，按 preset 的工具策略建 agent 并把压缩函数作为 loop driver 的 `compact`，adopt agent scope，最后用带 opened 与 agent handle 的输入应用 `host.sessionRows`（标题、feedback、schedule、goal）。

`dispose()` 先销毁 agent，再 `ctx.fiber.dispose()`。行清理、服务拆除与 JSONL 持久化 flush 都走这条级联，按挂载逆序执行；promise resolve 时会话文件已经完整。

## Further Exploration

- [`@new-harness/bundle-core`](../core/README.md)——服务、会话/preset 解析、provider 与 `<home>/llm.json`。
- [`@new-harness/bundle-tools`](../tools/README.md)——能力行。
- [`@new-harness/bundle-host`](../host/README.md)——环境、subagent、prompt、插件、压缩、会话之后的工具。
- [`@new-harness/profile`](../../boot/profile/README.md)——`RowMount` 与 `applyRows`。
- [`@new-harness/preset`](../../preset/preset/README.md)——preset 选择的模式。
- [`@new-harness/loop`](../../agent/loop/README.md)——跑轮次的 driver。
- [`@new-harness/session-persistence-jsonl`](../../session/persistence-jsonl/README.md)——会话文件。
- [`@new-harness/llm-deepseek`](../../llm/deepseek/README.md)、[`@new-harness/llm-openai`](../../llm/openai/README.md)、[`@new-harness/llm-anthropic`](../../llm/anthropic/README.md)——core bundle 挂载的 provider 描述符。
- [`@new-harness/compaction-summary`](../../compaction/summary/README.md)——基于模型的历史压缩。

## Model Experience

### What the model sees

一个 system section、环境块、最近一层 `AGENTS.md` 链、恢复的历史，以及所有启用行挂上的工具 schema。provider 配置永不进入 prompt：它只选端点、密钥变量名与目录元数据。

### Token effect

system section、环境块、指令、对话历史与工具 schema 每一步都发；文件工具结果作为 tool 消息追加。关掉工具行就去掉对应 schema。

### KV Cache effect

稳定的 system section 与前缀可以复用 provider 侧缓存；环境时间行与新工具结果追加在尾部。

## Known Limitations and Deferred Work

- **一个 harness 一个主 agent。** subagent 与 team 可以在运行时起，但 context 里只有一份主 agent handle。
- **行顺序固定。** 三组行按 core → tools → host 应用；要别的顺序就自己组行列表。
- **会话之后的行依赖入口。** `title`/`feedback`/`schedule`/`goal` 由 `createHarness()` 挂；只调 `composeHarness()` 不会挂它们。
- **不能重配置。** `createHarness()` 每进程/会话跑一次；`llm.json`、skills、MCP 服务器与插件都没有热重载。
- **sandbox 是策略或写限制。** `sandbox-local` 是命令禁用表；`windows-low` 限制写但不限读与网络。文件工具守住工作目录边界；shell 执行审批钩子放行的命令。
- **内置 provider 集合固定。** DeepSeek、Anthropic 与一个 OpenAI 兼容 provider；换厂商要 `llmFactory` 或新适配器。
- **provider 配置坏了也不阻断启动。** 所有诊断都是 `llmWarnings` 上的 warning；校验失败的 provider 保持 `configured: false` 直到下次 configure 成功。

## Dev Note

这个包现在刻意很薄：它拥有 `HarnessOptions`、`Harness`、组装顺序、开会话、建 agent 与 dispose。以前内联挂载的东西都在三个 bundle 里；`providers.ts` 与 `llm-config.ts` 已搬进 `@new-harness/bundle-core`。

`tests/base.spec.ts` 端到端覆盖组装行为（39 条契约测试）。`tests/llm-config.spec.ts` 用临时目录与假 descriptor 覆盖 `<home>/llm.json` 的解析、warning 路径与 apply 语义，不需要 key 也不联网。`npx tsx scripts/llm-providers.ts --json` 从种子临时 home 打印 provider 目录、合并后的模型与 warning；`--home <dir>` 可以看真实的 home。
