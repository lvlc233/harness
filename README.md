# New Harness

核心体验是 Agent 构成模式之间的切换：用户可以按任务选择，或自己定义 agent 的运行骨架（例如基础 ReAct，或先过思考门再决策），而不是只能在 ReAct 上叠提示词。


- 构成：[docs/项目工程架构开发.md](docs/项目工程架构开发.md)
- 哲学：[docs/Philosophy.md](docs/Philosophy.md)

## 架构

按角色分层，不按包数量组织。

### 入口

`apps/cli`、`apps/web`、`@new-harness/sdk`、`@new-harness/headless` 都只调用 `createHarness`，不复制组装。选项合成（profile 行 → `settings.json` → 入口显式输入）只在 `@new-harness/base` 的 `resolveHarnessOptions()` 一处实现，入口只负责解析自己的 flag。

`new-harness <profile>` 按 profile 的 `entry` 选入口：`chat`（缺省，终端 REPL）、`web`（HTTP 宿主）、`headless`（一条 prompt 后退出）、`sdk`（程序化客户端 REPL），`acp` 是保留值、本构建明确报不可用。已知子命令优先于 profile 名；各入口按需动态 import 自己的包，没被选中的入口不为 CLI 启动付费。

### 组装

`@new-harness/base` 挂载服务、工具、会话、模式和宿主共享件。组装仍是代码（`createHarness(options)`），但装配与能力开关都可以从 profile 覆盖：`<home>/profiles/<name>/profile.json` 的 `bundles` 选择加载哪些 bundle 包（缺省 `@new-harness/bundle-core` → `bundle-tools` → `bundle-host`），`compose` 给这些行打补丁（`disabled: true` 删行、`config` 整行替换、`insert.before/after` 重排），`rows` 按能力 id 覆盖 `system-prompt`、`route`、`compaction`、`environment`、`plugins`、`memory`、`session-tools`、`sandbox`、`lsp`、`goal`、`schedule`、`feedback`、`subagents`、`team`、`retries`，`disabled: true` 删除一行；preset 的 front matter 也可写 `rows: [{id, config?, disabled?}]`，按模式覆盖能力行，应用顺序在 profile 之后（模式更具体，最后胜）；未知 id 只进 `composeWarnings`，不创建行。`default` 隐式、无文件。行 `config` 会被行真的读取：`compose` 写 `{ "id": "sandbox", "config": { "enabled": false } }` 就不挂 sandbox provider，写 `{ "id": "compaction", "config": { "strategy": "summary" } }` 就换成摘要压缩器；config 没写的字段回落到 `createHarness` 选项，不写 config 时行为不变。不传 profile 时组装出的行集合与顺序与切片 1 的硬编码完全一致。CLI 与 Web 用 `--profile <name>` 选择；CLI 的 `--dump-profile` 打印解析结果（含 bundles/compose），`--dump-config` 在加载 bundle 后打印真正会挂载的行（`disabled`/`insert` 已生效），`--dump-config-schema` 打印 `profile.json` 的 JSON Schema（每个能力行与已加载的 bundle 行一个 `id` 钉住的分支，`rows[].config` 与 `compose[].config` 都带该行字段级 schema）。Web 在存在 `<home>/profiles/<name>/profile.json` 时热重载：文件内容变化后以同一 session id 重建活跃 harness，`/api/profile` 暴露 profile 名、bundle 名与组合行 id；CLI 也监听该文件，并在两次输入之间按新行重建 harness（沿用同一 session id，失败保留旧 harness）。`profile install <spec>` 把 bundle 包装进 `<home>/profiles/<name>/`（缺省 npm）并写回 `bundles`；`profile sync` 在 `node_modules` 丢失或换机器后按 `package.json` 重装，并报告哪些 `bundles` 仍解析不到（warning，不失败）；`profile remove` 卸载后清掉空的 `node_modules/@scope` 目录与 lock 里该包的 extraneous 记录；bundle 用可选的 `engines.newHarness` 声明宿主兼容性，未声明视为兼容，不兼容时安装回滚、不落清单。profile 也决定运行时数据根：`default` 用 base home，其它 profile 的会话、`settings.json`、presets、commands 与插件数据都落在它自己的目录 `<home>/profiles/<name>`（`profileDataHome()`）。`createHarness(options)` 是唯一组装点：只传 `{ profile }` 时也会按 `rows` 补能力开关与 `route`/`generation`；`settings.json` 只由 CLI 系入口（`chat` / `run` / `tui`）读取，Web 与 SDK/headless 不读。

### 配置优先级

从低到高，后应用的层覆盖前面的层；唯一的例外写在下面。别再在别处复述这张表，改规则只改这里。合成点只有 `@new-harness/base` 的 `resolveHarnessOptions()`。

| 层 | 内容 | chat / run / tui | web | sdk / headless |
|---|---|---|---|---|
| 1 | 内置缺省 | `createHarness` 与各 bundle 行的默认值 | 同左 | 同左 |
| 2 | bundle 行 | `bundles` 决定挂哪些行；行自身的默认行为 | 同左 | 同左 |
| 3 | profile | `rows` 按 id 覆盖能力行；`compose` 的 `disabled` / `insert` / 整行 `config` 补丁 | 同左 | 同左 |
| 4 | `settings.json` | 用户默认（provider / model / preset / cwd），覆盖 profile 行 | 不读 | 不读 |
| 5 | 入口显式输入 | CLI flags（route、preset、sandbox、read-only-tools、approval、retries、生成参数） | host options（`--model`、`--preset`、`--cwd`、`--yes`） | 调用方的 `HarnessOptions` |
| 6 | preset | 模式自带的 prompt / model / tools / readOnlyTools / `rows`（能力行覆盖，排在 profile 之后）；显式 `--preset` 压过 profile 的 `route` 行 | 会话 / 宿主 preset 同规则 | 同规则 |
| 7 | `llm.json` | provider 的 baseURL / 密钥环境变量 / 模型元数据；不覆盖显式 route 与生成参数 | 同左 | 同左 |
| 8 | 生成参数 | 显式 flag > profile `route` 行 > `llm.json` provider 默认 > 模型 `maxOutputTokens` 上限 | 同左 | 同左 |

层 6–8 不是叠在层 5 之上的开关，而是同一组字段内部的规则：preset 决定 model 的前提是没有显式 route；`llm.json` 与生成参数的默认在 `ctx.llm.prepareCall()` 里合并。

例外：**挂载参数**（bundle 行上的 `rows[].config` / `compose[].config`）与入口显式输入冲突时，profile 的 config 胜，入口输入只补 config 没写的字段。原因是 bundle 行先读 mount 的 config、缺字段才回落 `HarnessOptions`——profile 是部署期权威，入口是运行时选择。不挂载的能力行（`route` / `retries` / `preset`）只走选项通道，入口显式输入仍然压过 profile。

`--dump-profile` / `--dump-config` 打印的是第 3 层之后真正会挂载的行；各层自己的值分别用 `providers`、`settings`、`sessions` 等命令查看。

### agent 构成模式

一个 preset 文件定义一种**构成模式**：骨架 + 配置。

- 骨架（front matter 的 `skeleton`）：节点序列。`think` 是一次不提供工具的模型调用，它自己的 prompt 追加到该步主 system 之后；`gate` 同样是一次调用，按输出匹配 `routes` 跳转；`react` 是工具循环；`stop` 显式结束。节点按数组顺序执行，可以用 `next` 向前跳；省略 `skeleton` 等价于只有一个 `react` 节点，行为与旧预设一致。节点可以覆盖 `provider`/`model`、用 `tools.allow`/`tools.deny` 收窄工具面、用 `maxSteps` 限制自己跑几步。每个节点的每次模型调用都记成一个 step，`step/start` 的 `phase` 与 `node` 标明节点类型与 id。跳转只能向前，死节点与环在加载期报错。
- 内置模式：`react`、`think-gate`、`plan-execute`、`review-critic`。它们没有文件也总是可用；用户在 `<home>/presets/<name>.md` 写同名文件即覆盖。
- 配置：system prompt、provider / model、工具 schema 可见面与执行守卫、只读工具、最大步数、命令审批规则、sandbox 命令拒绝。

会话创建时把骨架快照写进会话头（`session.skeleton`），会话列表把它与模式名一起返回；恢复会话仍按当前模式文件解析，快照只用于展示与审计。

入口：CLI `--preset`；`new-harness modes` 列出模式，`modes show/validate/use <name>` 查看、校验、设为默认。Web 在设置 → 构成模式里用结构化编辑器列出/新增/编辑节点与 gate routes、看图预览与校验、保存/删除/用构成模式新建会话（源码视图仍保留）；内置模式只读，可另存副本。会话元数据记录模式与骨架快照，`--resume` 自动恢复。

计划是会话级开关（`SessionMeta.plan`）：激活时向系统提示词注入固定策略段，工具目录不变；`exit_plan` 必须经人评审，批准才退出，拒绝可带反馈，没有评审通道时失败关闭。CLI 支持 `/plan`、`/plan off`、`/plan <message>`，Web composer 识别同样的 `/plan` 前缀；HTTP 是 `POST /api/session/plan`，`/api/session`、`/api/sessions` 与 `/api/status` 都报告 `plan`。

### capability seam

每个 seam 都是 definition + provider + consumer，换 provider 不改工具：

| seam | definition | 本地 provider | consumers |
|---|---|---|---|
| 文件系统 | `@new-harness/fs` | `fs-local` | `tool-fs`、`tool-search` |
| 进程 | `@new-harness/subprocess` | `subprocess-local` | `shell-local`、`jobs` |
| shell | `@new-harness/shell` | `shell-local` | `tool-shell` |
| 沙箱 | `@new-harness/sandbox` | `sandbox-local` | `shell-local` |
| 审批 | `@new-harness/approval` | `approval-policy` | `tool-shell`、`jobs` |
| 图片附件 | `@new-harness/attachment` | `attachment-local` | `record`、`loop` |
| 浏览器 | `@new-harness/browser` | `browser-local`（本机 headless Edge/Chrome） | `tool-browser` |

浏览器 seam 的本地 provider 用本机 Edge/Chrome 的 headless 方式打开页面，只读：`browser_open` 取标题/正文、`browser_screenshot` 存 PNG，不支持点击/输入；找不到浏览器时工具返回明确错误。

注意：`sandbox-local` 仍是默认的 spawn 前策略门（root + deny 子串），不是 OS 隔离。profile 的 `sandbox` 行可设 `{ "kind": "os", "access": "read-only" | "workspace-write" | "danger-full-access" }` 启用 OS 文件访问限制：Linux 用 bubblewrap、macOS 用 `sandbox-exec`、Windows 用低完整性 ACL + 受限令牌。runner 不可用或无法保证请求的文件访问级别时失败关闭，绝不无限制运行；Windows 的 enforcement 是 `partial`（只限写，读/网络/进程不隔离），Linux/macOS 的文件写限制报告 `full`。图片附件按内容寻址落在 `<home>/attachments/<sha256>.<ext>`；record 与日志只存引用，loop 组请求时才通过 `ctx.attachments` 解析成内联字节交给适配器。写入时从 PNG/JPEG/WebP/GIF 头解析像素宽高，引用带可选的 `width`/`height`；估算按 `ceil(width/512) × ceil(height/512) × 85` token（附件包的 `estimateImageTokens()`）。每个请求的图片预算 token 优先：有尺寸的图片按估算 token 累计（`LoopBinding.imageTokenBudget`，缺省 4096），没有尺寸的图片（旧日志或头部解析失败）回落到字节预算（`LoopBinding.imageBytesBudget`，缺省 8 MiB，按解码后字节计）。超出时从最后一张开始换成占位文本 `[image omitted: <name 或 id>, ~<tokens> tokens, budget <budget> tokens]`（无尺寸图仍是 `[… <size> bytes, budget <budget>]`），增量读取在第一次超额后停下；占位只出现在发出去的请求里，record 与 `request/snapshot` 仍只有引用。user 消息的图片内联；`tool/result` 与 `assistant/message` 里的图片在 wire 上映射成确定性文本占位 `[image <id>]`。

### provider 配置

`llm.json` 决定 LLM provider 的 baseURL、密钥环境变量名与模型元数据，按 profile 数据根隔离：默认 profile 读 `<home>/llm.json`，其它 profile 读 `<home>/profiles/<name>/llm.json`。没有文件时用内置描述符的目录，provider 只在真正发起调用时才构建，配置本身不需要 API key。

```json
{
  "schemaVersion": 1,
  "providers": {
    "openai": {
      "baseURL": "http://127.0.0.1:11434/v1",
      "maxTokens": 8192,
      "temperature": 0.2,
      "models": [
        {
          "id": "llama3.2",
          "contextWindow": 131072,
          "reasoningEfforts": [{ "id": "high", "label": "High" }]
        }
      ]
    }
  }
}
```

坏配置不阻断启动：解析或 apply 的问题变成带文件名与字段路径的 warning（例如 `llm.json: providers.openai.baseURL must start with "http://" or "https://"`、`llm.json: unknown provider "local-proxy"`、`llm.json: providers.openai.models[0].id must be a non-empty string`、`llm.json: providers.openai.temperature must be a number within [0,2]`）；单个 provider 的配置被拒只让该 provider `configured=false` 并带 `error`，其它 provider 照常可用。查看入口：CLI `new-harness providers [--profile <name>] [--json]`，Web `GET /api/models` 的 `providers` 与 `llmWarnings`。

同一数据根下的 `pricing.json` 是 `usage` 的唯一价格来源（默认 profile 读 `<home>/pricing.json`，命名 profile 读 `<home>/profiles/<name>/pricing.json`）：按模型 id 声明每百万 token 的输入/输出价，`usage` 用它把会话里已记录的 token 换成金额；文件缺失或没有对应模型时不猜价，只报 token 与 `unknownCalls`。

### 生成参数

四个按次调用的生成参数（`reasoningEffort`、`maxTokens`、`temperature`、`stop`）按下面的顺序取值，后者只在前者缺席时生效：

1. CLI flag：`--reasoning-effort <id>`、`--max-tokens <n>`、`--temperature <n>`（`chat` 与 `run` 都支持，且逐字段覆盖）；`stop` 没有 CLI flag；
2. profile 的 `route` 行：`{ "id": "route", "config": { "provider": "...", "model": "...", "reasoningEffort": "high", "maxTokens": 8192, "temperature": 0.2, "stop": ["END"] } }`；
3. `llm.json` 的 provider 默认值：provider 条目上的 `reasoningEffort` / `maxTokens` / `temperature`；
4. 模型元数据：`maxTokens` 按「显式 > `models[].maxOutputTokens` > provider 默认」合并——模型声明了上限就用上限，provider 默认的 `maxTokens` 不再参与；`reasoningEffort` 与 `temperature` 没有元数据默认，缺席就保持不设置。

`stop` 只有显式来源：provider 配置与模型元数据都不提供它，CLI 也没有对应 flag，所以它只可能来自 profile 的 `route` 行；给出时必须是非空字符串数组。

合并在每次调用时做：loop 每步用当前 route 和显式 controls `await ctx.llm.prepareCall(route, controls)`，把结果（含物化后的 `maxTokens` 与冻结的 `stop` 副本）放进 `ChatRequest`。因此 `request/header` 里直接记录这一步真正生效的 `reasoningEffort` / `maxTokens` / `temperature` / `stop`，未生效的字段不写。`prepareCall()` 声明为异步，是为将来向适配器取精确模型能力预留调用点；当前仍只是静态目录的同步合并，`await` 不改变结果。`maxTokens` 超过模型的 `maxOutputTokens`、`stop` 不是非空字符串数组，都以 `LLM_INVALID_CALL_CONFIG` 拒绝；配置面里的非法值在解析期进 `llmWarnings` 并只丢弃该字段，不影响其它 provider。

会话恢复：入口或配置面显式解析出 route 时以本次配置为准；没有显式 route 时沿用会话头持久化的模型选择（`provider`/`model`/`reasoningEffort`）。恢复后第一步按当前配置重新解析生成参数，并写一条新的 `request/header`，不沿用旧 header 里的生成参数（对应 DSH 的 request waterfall 语义：header 是当步快照，变化时替换）。

Anthropic 适配器把 `reasoningEffort` 翻成 Messages API 的 `thinking.budget_tokens`：`low`=2048、`medium`=4096、`high`=8192、`max`=16384，且预算必须小于 `max_tokens`（放不下时收敛到 `max_tokens - 1`；低于 API 下限 1024 则保持不映射）。没有对应档位的力度（如 `off` 或自定义 id）同样不映射。开启 thinking 时不发送 `temperature`，因为 API 只接受 1。

### durable session

record 里持久化 `turn/start`、`step/start`、`request/header`（provider/model、当步工具名与生效的 `reasoningEffort`/`maxTokens`/`temperature`/`stop`）、`request/snapshot`（record 派生不出来的请求输入：system、注入、压缩结果、工具声明、context；内容未变时只写 hash）、`assistant/attempt`、`tool/result`、`turn/end` 与 usage；JSONL 持久化、轮次投影、fork、resume 都从这些事件派生，`replayRequests()` 用 header + snapshot 逐步重建当时的请求；`/api/history` 的 UI 事件切片不返回 `request/snapshot`。历史回放把 `step/start` 的 `phase`/`node` 转成 assistant 气泡上的阶段标记，构成模式的每一步在对话里可见。会话头更新与插件 disabled 列表走跨进程文件锁 + 原子替换；`sessions search` 用 `@new-harness/session-query` 跨 JSONL 搜索标题与用户/助手/工具文本，坏行计数不吞。

会话持久化有检查点屏障：模型请求前、顶层工具正文执行前、下一步请求前都先 flush；flush 失败写 `checkpoint/failed` 并让该轮失败——不发模型请求、不执行工具、不开始下一步。恢复时，有 tool call 但没有对应 result 的中断调用会补一条 `TOOL_OUTCOME_UNKNOWN:` 的 `tool/result`（`isError`），不重放副作用、不自动重试。检查点保证“已经写进 record 的工作不丢”，不保证外部副作用恰好一次；未完成的 assistant 流仍是瞬态。

### host / client

`@new-harness/host-api` 拥有 `/api/*` 与 SSE，`@new-harness/host-sessions` 管理当前 harness；`apps/web` 组装、端口、静态服务。

`apps/client` 是工作台前端（React + Vite）：`npm run build:client` 产出 `apps/client/dist`，`apps/web` 只服务这份产物；产物缺失时启动直接报错（先构建，或用 `HARNESS_DIST` 指向一个带 `index.html` 的目录）。会话、对话、文件、构成模式、插件、子代理、用量与任务都走当前 `/api`。`/api` 由宿主提供给前端与其它客户端：

- 会话：`GET/POST /api/session`、`POST /api/session/model`（切换会话模型/推理强度，下一次请求生效）、`POST /api/session/plan`（切换计划）、`POST /api/session/queue`、`POST /api/session/steer`、`POST /api/session/fork`（`atSeq` 前缀分支）、`POST /api/session/budget`（设置/清除会话 token 预算）、`GET /api/sessions`、`GET /api/sessions/search?q=&limit=`（跨会话全文搜索）、`GET /api/trace?sessionId=`（执行轨迹 span 树）、`GET /api/history`、`GET /api/turns`
- 对话：`POST /api/chat`（SSE：`delta` / `tool` / `tool-result` / `approval` / `error` / `done`）、`POST /api/approval`
- 工作台：`GET /api/status`（有预算时带 `budget`/`usage`）、`GET /api/models`、`GET /api/tree`、`GET /api/file`、`GET /api/usage`（按模型与构成阶段的 token/成本）、`GET /api/jobs`、`GET /api/jobs/<id>/output`、`POST /api/jobs/<id>/kill`、`GET/POST /api/tasks`、`POST /api/tasks/<id>/start|retry|cancel`
- 其余：`/api/modes`、`/api/plugins`、`/api/subagents`

新工作台仍保留的分支 / 重试 / 改名 / 删除 / 置顶没有后端路由，操作会明确报“当前后端未接入”（resume 没有入口）。旧内联页已删除，`apps/web` 只服务构建产物。本轮已删除压缩、检查点、还原/提交、终端执行、新建 Harness、添加工作区等假成功入口，也删掉了 MCP/技能/钩子演示页；构成模式、插件、子代理、用量、计划与任务都走真实后端。

UI 按挂载点拆成 `@new-harness/client-ui-*` 包：`core`（store/类型/运行时）、`kit`（弹窗与基础件）、`shell`（骨架）、`chat`、`inspector`、`files`、`tasks`、`insights`、`extensions`、`settings`、`terminal`、`palette`。内容区不是静态 import，而是 **UI 行**：每个包导出 `manifest = { id, slot, component }`，`apps/client/src/ui` 负责装配：

- `slot` 只有三种：`stage`（主区域视图）、`overlay`（设置/终端/命令面板）、`inspector`（右侧面板）。
- `resolveRows(defaults, overrides)` 纯函数：按 id 覆盖、`disabled` 删除、`use` 换成另一个已注册行的组件、`order` 排序；每行独立 ErrorBoundary，一行崩不影响其他行。
- 部署期覆盖：在 `apps/client/public/ui.rows.json` 放 `{"rows":[{"id":"terminal","disabled":true}]}`，启动时加载；仓库里的 `ui.rows.example.json` 是示例，改名才生效。
- `shell` 五个组件（`Rail` / `TopBar` / `StatusBar` / `ToastStack` / `NotificationsPopover`）是骨架，静态 import，不做行。

运行时 UI 插件（DSH 模型）：插件是一个目录 `<home>/ui-plugins/<dir>/`，含 `package.json` 与 `client.js`（ESM）。

```json
{
  "name": "@local/ui-hello",
  "newHarness": {
    "client": {
      "platform": "web",
      "inject": ["@new-harness/client-ui-core"],
      "rows": [{ "id": "hello", "slot": "stage", "title": "你好" }]
    }
  },
  "exports": { "./client": "./client.js" }
}
```

```js
// client.js：默认导出一个 apply，返回每个行 id 的 render
export default function apply(api) {
  return { render: { hello: (props) => api.h('div', null, 'hello') } }
}
```

宿主扫描目录合成启动图 `GET /ui-plugins/boot.json`：`{ release, revision, entries: [{ id, url, inject, rows, rev, external, styles }], warnings }`。条目按 `inject` 拓扑排序，缺失/成环/被禁用的条目剔除并写 `warnings`；`release = { version, commit }` 是宿主身份，`entry.rev` 是该插件制品（清单 + client.js + styles）的 sha1，制品变化只影响自己的 rev。

页面读图后按行懒加载 `client.js`（首次渲染才 `import()`，URL 带 `?rev=` 破缓存），`apply(api)` 每个插件只调一次：

- `api = { React, h, Fragment, modules, ctx, provide, get, effect }`。每个插件是一个真正的 Cordis fiber：`provide/get/effect` 代理到该 fiber 的 `ctx.provide/ctx.get/ctx.effect`，卸载时由 Cordis 级联撤回服务、执行 effect cleanup；`api.ctx` 就是插件自己的 Cordis Context，服务级依赖可以自行 `ctx.inject([...], cb)`。`modules` 是固定模块表（`react` / `react-dom` / `react-dom/client`），插件在清单 `external` 里声明依赖的外部模块，缺一个就不应用该插件；`inject` 的插件先应用（拓扑顺序由宿主给）。
- `apply` 返回 `{ render: { [rowId]: (props) => ReactNode }, dispose? }`；`styles` 里的相对路径会注入 `<link data-ui-plugin>`，移除时删掉。

热替换：`GET /ui-plugins/events`（SSE）推 revision；页面按 `entry.id + entry.rev` diff——新增只注册行，变更先 `dispose` 再应用，移除清行、注销服务、删样式；`release` 不一致才整页重载，`sync` 失败也重载兜底。同 id 覆盖内建行、新 id 追加，之后仍走 `ui.rows.json` 覆盖。启用/禁用：`<home>/ui-plugins/config.json` 的 `{ "disabled": ["@local/ui-hello"] }`。插件是本地受信代码，加载即执行，协议不含沙箱。

### web host 的威胁模型

对手是「用户自己浏览器里的恶意页面」，不是本机进程，也不是网络上的攻击者：默认只绑定 loopback；loopback 部署只接受 loopback 的 `Host`（挡 DNS rebinding）；写请求再判一次同源 `Origin` / `Sec-Fetch-Site`；缺这两个头的是 curl/SDK，放行。没有鉴权的本机进程不受这层保护——那需要 token，换任何防御层都挡不住。非 loopback 绑定必须显式给 token。

### 扩展

`<home>/plugins/<name>/plugin.json`（清单：name/version/entry/dependencies/permissions.tools）或 legacy `<home>/plugins/*.mjs`；loader 按依赖拓扑加载，缺依赖/环/版本不符/权限声明与实际注册工具不一致都在加载期失败，`<home>/plugins.json` 记录 disabled。CLI `new-harness plugins list|install|remove|enable|disable|reload`；Web 扩展页列出/启停/重载，install/remove 目前是 API。另有 `mcp.json`（tools + resources）、`lsp.json`、skills、presets、commands。

### 仍未完成

- Windows 低完整性写隔离覆盖 shell、jobs 与 subagent（subagent 按 preset 的 `sandbox: windows-low` 走低完整性子进程）；读/网络隔离、AppContainer、MCP/LSP/插件隔离仍未做
- 多用户/账号隔离
- session 格式：只有一个当前版本（`SESSION_FORMAT_VERSION = 2`），读到其它版本直接报错、不做迁移；没有 v3、格式目录或 sqlite 后端
- 插件生命周期：有显式 reload/disable，缺清单、权限与文件监听
- scoped tools：agent.ctx 是 scope，agent.scopedTools 自动带 scope；构成模式可通过节点 `tools` 与 `rows` 覆盖工具面，但 agent scope 仍是 scoped 工具的归属
- 前端工作台：聊天、会话、文件、构成模式（设置 → 构成模式：结构化编辑器/图预览/校验/保存/删除/用构成模式新建会话）、插件（扩展：列出/重载/禁用/启用；安装删除走 API）、子代理（右侧面板：Agent 树/停止/默认子代理构成模式）、轨迹（右侧面板：turn→step 的 phase/node/耗时/状态与工具 span）、用量（按模型与构成阶段的 token/成本）、预算（设置 → 预算：设置/清除/已用/剩余/超限提示）、计划（composer 的 `/plan`、`/plan off`、计划提示条与评审卡）、任务（`/api/jobs`：真实列表/输出/停止，历史任务只保留生命周期事实）、运行中排队与 `/steer` 接当前后端；模型与推理强度已接会话级选择（切换从下一次模型请求生效，正在流式的请求保持原选择），审批策略控件仍以 `display:none` 隐藏；compact、checkpoint、workspace 添加与 workbench 实例未接后端，相关入口已删除或隐藏；terminal 不是删除或隐藏，而是渲染“终端未接入：当前版本没有可用的本地 shell 通道”的空态（`packages/client-ui/terminal/src/TerminalPanel.tsx`）

### 多 agent

subagent 运行时（`ctx.subagents` + delegation provider）、delegate/team/`workflow_steps`（旧步骤式）与 `workflow`（脚本编排）工具、子会话持久化与 parent 元数据已接；`workflow` 在审批后把脚本放进隔离 vm，提供 `agent()/parallel()/pipeline()/phase()/log()`，返回 JSON；vm 不是安全边界，审批与超时才是硬约束。新工作台右侧面板有子代理页（Agent 树、停止、默认子代理构成模式）。另有兄弟/广播消息通道：`ctx.agentMessages` 与 `agent_send`/`agent_broadcast`/`agent_inbox`，只允许父子或同父兄弟，消息写入 per-agent 持久 inbox 并镜像 `agent/message` 审计事件，不自动唤醒模型。轨迹页用 `GET /api/trace` 展示 turn→step 的 phase/node、耗时、状态与工具 span。

### 目录约定

- `packages/web` 是抓取/搜索能力，`apps/web` 是宿主；同名不是重复。
- 包统一 `packages/<domain>/<package>`；单包域保留，不为少一层拍平，避免 22 个路径迁移。

## 运行 CLI

```sh
npm install
$env:DEEPSEEK_API_KEY = "..."   # PowerShell；bash 用 export
npm run chat
```

常用选项：

```sh
npm run chat -- --resume
npm run chat -- --session my-session
npm run chat -- --cwd ./project --home ./.harness
npm run chat -- usage --session my-session
npm run chat -- trace --session my-session
npm run chat -- replay --session my-session
npm run chat -- eval run packages/eval/eval/tests/fixtures
```

会话写在 `--home` 指定目录的 `sessions/<id>.jsonl`；默认是当前目录下的 `.harness`。带 `--profile <name>` 时 `--home` 是 base home，非默认 profile 的会话、设置、presets、commands 与插件数据都落在 `<home>/profiles/<name>`。

## 运行 TUI

```sh
npm run tui
npm run tui -- --resume
npm run tui -- --session my-session --cwd ./project
```

全屏界面（alternate screen + raw mode）：流式正文、每次工具调用一张卡片、输入行上方 `[y/N]` 审批，`--yes` 跳过审批。stdin/stdout 不是 TTY（CI、管道）时直接打印错误并以退出码 2 结束，不会挂住；脚本化输入用 `npm run chat`。

## 运行 Web

```sh
npm install
npm run web            # 先构建 apps/client，再启动 host
npm run web:serve      # 跳过前端构建，直接用已有 dist 启动
```

打开打印出的地址；`--port`、`--cwd`、`--home`、`--preset`、`--profile` 与 CLI 同名选项一致；带非默认 profile 时数据根同样是 `<home>/profiles/<name>`。默认只绑定 `127.0.0.1`，shell 命令默认拒绝，`--yes` 才允许。前端单独构建用 `npm run build:client`。







## 一次性运行

```sh
npm run chat -- run "explain the build" --json
```

## 程序化调用

```ts
import { createClient } from '@new-harness/sdk'

const client = await createClient({ onEvent: (event) => {
  if (event.type === 'delta') process.stdout.write(event.text)
} })
const answer = await client.run('hello')
await client.close()
```
