# New Harness

核心体验是不同 agent 模式之间的切换：在我们的 harness 里快速构建不同的体验，而不是快速构建不同的 harness。


- 构成：[docs/项目工程架构开发.md](docs/项目工程架构开发.md)
- 哲学：[docs/Philosophy.md](docs/Philosophy.md)

## 架构

按角色分层，不按包数量组织。

### 入口

`apps/cli`、`apps/web`、`@new-harness/sdk`、`@new-harness/headless` 都只调用 `createHarness`，不复制组装。

`new-harness <profile>` 按 profile 的 `entry` 选入口：`chat`（缺省，终端 REPL）、`web`（HTTP 宿主）、`headless`（一条 prompt 后退出）、`sdk`（程序化客户端 REPL），`acp` 是保留值、本构建明确报不可用。已知子命令优先于 profile 名；各入口按需动态 import 自己的包，没被选中的入口不为 CLI 启动付费。

### 组装

`@new-harness/base` 挂载服务、工具、会话、模式和宿主共享件。组装仍是代码（`createHarness(options)`），但装配与能力开关都可以从 profile 覆盖：`<home>/profiles/<name>/profile.json` 的 `bundles` 选择加载哪些 bundle 包（缺省 `@new-harness/bundle-core` → `bundle-tools` → `bundle-host`），`compose` 给这些行打补丁（`disabled: true` 删行、`config` 整行替换、`insert.before/after` 重排），`rows` 按能力 id 覆盖 `system-prompt`、`route`、`compaction`、`environment`、`plugins`、`memory`、`session-tools`、`sandbox`、`lsp`、`goal`、`schedule`、`feedback`、`subagents`、`team`、`retries`，`disabled: true` 删除一行；`default` 隐式、无文件。行 `config` 会被行真的读取：`compose` 写 `{ "id": "sandbox", "config": { "enabled": false } }` 就不挂 sandbox provider，写 `{ "id": "compaction", "config": { "mode": "summary" } }` 就换成摘要压缩器；config 没写的字段回落到 `createHarness` 选项，不写 config 时行为不变。不传 profile 时组装出的行集合与顺序与切片 1 的硬编码完全一致。CLI 与 Web 用 `--profile <name>` 选择；CLI 的 `--dump-profile` 打印解析结果（含 bundles/compose），`--dump-config` 在加载 bundle 后打印真正会挂载的行（`disabled`/`insert` 已生效），`--dump-config-schema` 打印 `profile.json` 的 JSON Schema（每个能力行与已加载的 bundle 行一个 `id` 钉住的分支，`rows[].config` 与 `compose[].config` 都带该行字段级 schema）。Web 在存在 `<home>/profiles/<name>/profile.json` 时热重载：文件内容变化后以同一 session id 重建活跃 harness，`/api/profile` 暴露 profile 名、内容 sha1 revision、bundle 名与组合行 id；CLI 也监听该文件，并在两次输入之间按新行重建 harness（沿用同一 session id，失败保留旧 harness）。`profile install <spec>` 把 bundle 包装进 `<home>/profiles/<name>/`（缺省 npm）并写回 `bundles`；`profile sync` 在 `node_modules` 丢失或换机器后按 `package.json` 重装，并报告哪些 `bundles` 仍解析不到（warning，不失败）；`profile remove` 卸载后清掉空的 `node_modules/@scope` 目录与 lock 里该包的 extraneous 记录；bundle 用可选的 `engines.newHarness` 声明宿主兼容性，未声明视为兼容，不兼容时安装回滚、不落清单。profile 也决定运行时数据根：`default` 用 base home，其它 profile 的会话、`settings.json`、presets、commands 与插件数据都落在它自己的目录 `<home>/profiles/<name>`（`profileDataHome()`）。

### 配置优先级

从低到高，后应用的层覆盖前面的层；唯一的例外写在下面。别再在别处复述这张表，改规则只改这里。

| 层 | 内容 | 说明 |
|---|---|---|
| 1 | 内置缺省 | `createHarness` 与各 bundle 行的默认值 |
| 2 | bundle 行 | `bundles` 决定挂哪些行；行自身的默认行为 |
| 3 | profile | `rows` 按 id 覆盖能力行；`compose` 的 `disabled` / `insert` / 整行 `config` 补丁 |
| 4 | `settings.json` | CLI 入口的用户默认（provider / model / preset / cwd），覆盖 profile 行 |
| 5 | CLI flags | 显式选择（route、preset、sandbox、read-only、approval、retries、生成参数）最高 |
| 6 | preset | 模式自带的 prompt / model / tools / readOnly；显式 `--preset` 压过 profile 的 `route` 行 |
| 7 | `llm.json` | provider 的 baseURL / 密钥环境变量 / 模型元数据；低于显式 route 与生成参数 |
| 8 | 生成参数 | 显式 flag > profile `route` 行 > `llm.json` provider 默认 > 模型 `maxOutputTokens` 上限 |

例外：**行挂载参数**（`rows[].config` / `compose[].config`）与 CLI flags 冲突时，profile 的 config 胜，CLI flag 只补 config 没写的字段。原因是 bundle 行先读 mount 的 config、缺字段才回落 `HarnessOptions`——profile 是部署期权威，CLI 是运行时选择。

`--dump-profile` / `--dump-config` 打印的是第 3 层之后真正会挂载的行；各层自己的值分别用 `providers`、`settings`、`sessions` 等命令查看。

### agent 模式

一个 preset 文件同时决定：

- system prompt
- provider / model
- 工具 schema 可见面与执行守卫
- 只读
- 最大步数
- 命令审批规则
- sandbox 命令拒绝

入口：CLI `--preset` / `modes`，Web 模式下拉与编辑器；会话元数据记录模式，`--resume` 自动恢复。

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

浏览器 seam 的本地 provider 用本机 Edge/Chrome 的 headless 模式打开页面，只读：`browser_open` 取标题/正文、`browser_screenshot` 存 PNG，不支持点击/输入；找不到浏览器时工具返回明确错误。

注意：`sandbox-local` 是 spawn 前的策略门（root + deny 子串），**不是 OS 隔离**。图片附件按内容寻址落在 `<home>/attachments/<sha256>.<ext>`；record 与日志只存引用，loop 组请求时才通过 `ctx.attachments` 解析成内联字节交给适配器。写入时从 PNG/JPEG/WebP/GIF 头解析像素宽高，引用带可选的 `width`/`height`；估算按 `ceil(width/512) × ceil(height/512) × 85` token（附件包的 `estimateImageTokens()`）。每个请求的图片预算 token 优先：有尺寸的图片按估算 token 累计（`LoopBinding.imageTokenBudget`，缺省 4096），没有尺寸的图片（旧日志或头部解析失败）回落到字节预算（`LoopBinding.imageBytesBudget`，缺省 8 MiB，按解码后字节计）。超出时从最后一张开始换成占位文本 `[image omitted: <name 或 id>, ~<tokens> tokens, budget <budget> tokens]`（无尺寸图仍是 `[… <size> bytes, budget <budget>]`），增量读取在第一次超额后停下；占位只出现在发出去的请求里，record 与 `request/snapshot` 仍只有引用。user 消息的图片内联；`tool/result` 与 `assistant/message` 里的图片在 wire 上映射成确定性文本占位 `[image <id>]`。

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

会话恢复以**当前配置面**为准：恢复后第一步按当前的 flag / profile 行 / `llm.json` 重新解析，并写一条新的 `request/header`，不沿用旧 header 里的值（对应 DSH 的 request waterfall 语义：header 是当步快照，变化时替换）。

Anthropic 适配器把 `reasoningEffort` 翻成 Messages API 的 `thinking.budget_tokens`：`low`=2048、`medium`=4096、`high`=8192、`max`=16384，且预算必须小于 `max_tokens`（放不下时收敛到 `max_tokens - 1`；低于 API 下限 1024 则保持不映射）。没有对应档位的力度（如 `off` 或自定义 id）同样不映射。开启 thinking 时不发送 `temperature`，因为 API 只接受 1。

### durable session

record 里持久化 `turn/start`、`step/start`、`request/header`（provider/model、当步工具名与生效的 `reasoningEffort`/`maxTokens`/`temperature`/`stop`）、`request/snapshot`（record 派生不出来的请求输入：system、注入、压缩结果、工具声明、context；内容未变时只写 hash）、`assistant/attempt`、`tool/result`、`turn/end` 与 usage；JSONL 持久化、轮次投影、fork、resume 都从这些事件派生，`replayRequests()` 用 header + snapshot 逐步重建当时的请求；`/api/history` 的 UI 事件切片不返回 `request/snapshot`。

### host / client

`@new-harness/host-api` 拥有 `/api/*` 与 SSE，`@new-harness/host-sessions` 管理当前 harness；`apps/web` 组装、端口、静态服务。

`apps/client` 是工作台前端（React + Vite）：`npm run build:client` 产出 `apps/client/dist`，`apps/web` 优先服务这份产物（dist 不存在时退回旧的 `client.html/css/js` 内联页）。前端数据层走当前 `/api`：

- 会话：`GET/POST /api/session`、`GET /api/sessions`、`GET /api/history`、`GET /api/turns`
- 对话：`POST /api/chat`（SSE：`delta` / `tool` / `tool-result` / `approval` / `error` / `done`）、`POST /api/approval`
- 工作台：`GET /api/status`、`GET /api/models`、`GET /api/tree`、`GET /api/file`
- 其余：`/api/modes`、`/api/plugins`、`/api/subagents`

旧前端里没有对应后端的能力（retry / fork / resume / 会话改名删除）会明确报“当前后端未接入”，不静默假成功。

UI 按挂载点拆成 `@new-harness/client-ui-*` 包：`core`（store/类型/运行时）、`kit`（弹窗与基础件）、`shell`（骨架）、`chat`、`inspector`、`files`、`tasks`、`insights`、`extensions`、`settings`、`terminal`、`palette`。内容区不是静态 import，而是 **UI 行**：每个包导出 `manifest = { id, slot, component }`，`apps/client/src/ui` 负责装配：

- `slot` 只有三种：`stage`（主区域视图）、`overlay`（设置/终端/命令面板）、`inspector`（右侧面板）。
- `resolveRows(defaults, overrides)` 纯函数：按 id 覆盖、`disabled` 删除、`use` 换成另一个已注册行的组件、`order` 排序；每行独立 ErrorBoundary，一行崩不影响其他行。
- 部署期覆盖：在 `apps/client/public/ui.rows.json` 放 `{"rows":[{"id":"terminal","disabled":true}]}`，启动时加载；仓库里的 `ui.rows.example.json` 是示例，改名才生效。
- `shell` 四个组件是骨架，静态 import，不做行。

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

### 扩展

`<home>/plugins/*.mjs`、`mcp.json`（tools + resources）、`lsp.json`、skills、presets、commands。

### 仍未完成

- Windows 低完整性写隔离仅覆盖 shell/jobs；读/网络隔离、AppContainer、MCP/LSP/插件隔离仍未做
- 多用户/账号隔离
- session 格式：只有一个当前版本（`SESSION_FORMAT_VERSION = 2`），读到其它版本直接报错、不做迁移；没有 v3、格式目录或 sqlite 后端
- 插件生命周期：有显式 reload/disable，缺清单、权限与文件监听
- scoped tools：agent.ctx 是 scope，agent.scopedTools 自动带 scope；模式还不能声明 scoped 工具
- 前端工作台：聊天、会话、文件已接当前后端；tasks/insights/extensions 仍用旧前端的本地数据，workbench 实例与 /api/workbenches 未接后端

### 多 agent

subagent 运行时（`ctx.subagents` + delegation provider）、delegate/team/workflow 工具、子会话持久化与 parent 元数据已接；Web 有 subagents 面板与父子会话分组。界面还没有 agent 树/DAG 视图，是否要做见 `docs/待决策.md`。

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

打开打印出的地址；`--port`、`--cwd`、`--home`、`--preset` 与 CLI 同名选项一致。默认只绑定 `127.0.0.1`，shell 命令默认拒绝，`--yes` 才允许。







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
