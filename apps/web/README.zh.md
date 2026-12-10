# @new-harness/web

[English](README.md) | 中文

## Summary

harness 的 Web host：服务 `HARNESS_DIST` 指向的壳产物（dev 覆盖，任意带 `index.html` 的目录），没设时服务 supervisor 当前 release artifact 的壳、`@new-harness/host-api` 路由，以及可切换会话的 `SessionHost`。它复用 `@new-harness/base` 的 `createHarness`；服务端不拥有页面标记。没有壳来源时启动直接报错，不回落到任何其它页面。

## Usage

```sh
npx tsx apps/supervisor/src/bin.ts up     # 正式：boot 当前 release artifact
npm run web:serve                          # 服务该 release 的壳；不设 HARNESS_DIST

npm run build:studio                      # dev：构建 studio 壳到 apps/studio/dist
HARNESS_DIST=apps/studio/dist npm run web:serve
HARNESS_DIST=apps/studio/dist npm run web:serve -- --port 4173 --cwd ./project --home ./.harness
HARNESS_DIST=apps/studio/dist npm run web:serve -- --profile coder
```

打开打印出的地址。`Ctrl+C` 停止服务并释放 harness。配置 token 时用 `<url>/?token=<secret>` 打开，页面才能给 API 调用带上鉴权。

### 安全模型

默认部署是**loopback + 无 token**，它的安全性依赖两道检查。服务只绑 `127.0.0.1`，并且只接受 `Host` 为 `127.0.0.1`、`localhost`、`[::1]` 的请求（忽略端口），其余一律 `403 host not allowed`。这道 allowlist 挡的是 DNS rebinding：`evil.com` 上的页面把域名指到 `127.0.0.1` 后，浏览器发 `Host: evil.com` 配 `Origin: http://evil.com`——单靠 `Origin`/`Host` 等值比对拦不住这对「同源」。跨站写请求另外由 `Origin`/`Sec-Fetch-Site` 检查拒绝。

绑定非 loopback 地址（`WebHostOptions.host`）会关掉 allowlist，因此必须显式配 token：没有 `--token`/`HARNESS_WEB_TOKEN` 时服务拒绝启动（`refusing to bind <host> without a token`），而不是暴露一个无鉴权的 API。这里没有 TLS：非 loopback 绑定时 Bearer token 会明文过网，需要在前置一层做 TLS 终止。

`--home` 是 *base* home（`profiles/` 的容器）。`default` 直接用它；带 `--profile <name>` 时服务端把数据根解析成 `<home>/profiles/<name>`，会话、`settings.json`、插件数据与 `ui-plugins/` 都和该 profile 的 `profile.json` 放在一起。`WebHostOptions.home` 保持 base home 语义；服务端用 `profileDataHome()` 做映射。

每个会话以 profile 为底，再叠加显式的 `WebHostOptions` 字段。`--dump-profile` 只加载一次、打印后退出，不会打开端口。解析后的 profile 会作为 `profile` 传给 `createHarness`，所以它的 `bundles` 决定加载哪些 bundle 包、`compose` 给这些行打补丁；被忽略的 compose 条目在组装 harness 时以 `profile: compose: ...` 写到 stderr。`WebHostOptions.profile` 仍然是 profile *名*——服务端解析它，再传 `ResolvedProfile` 本身。

监督模式下第一条消息的模型来自 hostd，不来自 `--model`：`web:serve` 只代理 API，supervisor 起 hostd 时不带模型参数。hostd 的 route 依次是入口显式 route、数据根 `llm.json` 顶层的 `default: { provider, model }`（`<home>/llm.json`，或 `<home>/profiles/<name>/llm.json`）、profile 的 `route` 行、最后 `deepseek / deepseek-chat`。`GET /api/llm` 报告这个 `default`（文件里没有时省略），`PUT /api/llm` 用 `{ "default": { "provider", "model" } }` 设置、用 `{ "default": null }` 清除；坏 `default`（provider 未挂载、model 为空）进 `llmWarnings` 并让 route 保持回落，不阻塞启动。内嵌 hostd 的 dev 路径（`HARNESS_DIST=... npm run web:serve`）仍通过同一层入口 route 支持 `--model`。

运行中的宿主会热重载 profile：启动时 `<baseHome>/profiles/<name>/profile.json` 存在的话，服务端用 `watchProfile()` 监听它，内容变化时重读 profile、以同一 session id 重建活跃 harness、让 `/api/profile` 返回新快照，并释放上一代 harness。清单坏掉或重建失败时保留旧 profile/harness，往 stderr 写 `profile: ...`，并把失败追加进 `/api/profile` 的 `warnings`——进程不退出。没有文件的 `default` 不监听，行为与之前完全一致。重载是重建而不是打补丁：JSONL 对话还在（session id 不变），但 todo 列表、已挂载的 MCP/LSP 客户端、插件运行态这类只活在内存里的会话状态会重来。

## API

- `GET /`——壳产物入口 `index.html`：设了 `HARNESS_DIST` 用它，否则用 supervisor 当前 release artifact 的壳；没有壳来源时启动直接报错，不再回落到其它页面。其它 GET 路径回落到入口页（SPA）；
- `GET /assets/*`、`/favicon.svg`——构建资源，按扩展名给 content-type，不需要 token；
- `GET /ui-plugins/boot.json`——合成后的 UI 插件启动图：`{ release: { version, commit }, revision, entries: [{ id, url, inject, rows, rev, external, styles }], warnings }`。条目来自 `<home>/ui-plugins/*/package.json` 的 `newHarness.client`，按 `inject` 拓扑排序；被禁用、缺失或成环的插件剔除并写 warning；`entry.rev` 是该插件的制品哈希，`external`/`styles` 从清单透传，启动图或任一制品变化时 `revision` 必变；
- `GET /ui-plugins/<dir>/<file>`——插件包内文件（两段路径，只放行 `.js`/`.mjs`/`.css`/`.json`/`.map`，模块给 `text/javascript`），响应带 `cache-control: no-store`；逃逸、包外子目录、符号链接、其它扩展名一律 `404`；
- `GET /ui-plugins/events`——SSE，插件清单或文件变化时推 `{ revision }`；页面按新图热替换插件行，只有宿主 `release` 变化才整页重载；
- `POST /api/chat`，body `{ "message": "..." }` 或 `{ "blocks": [...] }`——`text/event-stream`；blocks 为 `{ type: "text", text }` / `{ type: "image", attachment }`，存在时优先于 `message`：
  - `delta { text }`——流式正文；
  - `tool { name }`——一次工具调用；
  - `tool-result { content, isError }`——工具结果；
  - `approval { id, command, cwd }`——一条 shell 命令等待决定，用 `POST /api/approval { id, allow }` 回答；
  - `error { message }`——本轮失败；
  - `done { sessionId }`；
- `GET /api/session`、`POST /api/session`——当前会话、它的模型选择（`selection`）、计划（`plan`）与 Agent 模式 id（`mode`），以及新建或切换。`POST` 接受 `{ sessionId?, mode?, budget? }`；`mode` 只在**创建**会话时生效（已打开的会话换模式返回 `400`，因为核心没有运行时的 `setMode`）；
- `GET /api/modes`、`GET /api/modes/<id>`、`POST /api/modes`、`DELETE /api/modes/<id>`、`POST /api/modes/validate`——内置模式与 `<home>/modes/*.md`，接到 `@new-harness/mode`：列表行是 `{ id, description?, builtin }`，详情是 `{ mode, builtin, content }`（模式本体只带 id/描述/prompt/能力/组织/策略，不带模型、工具名或拓扑），校验与创建收 `{ id, content }`，删除只删文件（没有文件的内置模式回 `deleted: false`，覆盖内置的文件删掉后回落到内置）；
- `POST /api/session/model`，body `{ provider, model, reasoningEffort? }`——切换当前（或 `x-session-id` 指定的）会话的模型选择，写进会话头并从下一次模型请求生效；运行中允许切换，正在流式执行的请求保持原样；
- `POST /api/session/plan`，body `{ active: boolean }`——切换会话的计划，返回 `{ sessionId, plan }`。激活时下一次请求的系统提示词多一段计划策略（工具目录不变），`exit_plan` 提交计划后经审批弹层评审：批准退出计划，拒绝保持并返回反馈。计划评审复用 `approval` SSE 事件与 `POST /api/approval { id, allow }`（`allow: true` 表示批准）；
- `GET /api/profile`——profile 快照 `{ name, dir, bundles, rows, sessionRows, warnings }`：`bundles` 保持声明顺序，`rows`/`sessionRows` 是打过 bundle `compose`、按挂载顺序排列的行 id，`warnings` 合并 profile 解析与 compose 警告，也包含热重载失败记录。与 `/api/*` 同样需要鉴权；非 GET 返回 `405`；
- `GET /api/sessions`（行内可带 `mode`）、`GET /api/sessions/search?q=&limit=`、`GET /api/trace?sessionId=`、`GET /api/turns`——已保存会话、跨会话全文搜索（标题与 user/assistant/tool 文本，结果有界并携带 `skippedLines`/`error` 诊断）、执行轨迹（turn→step→model/tool，未知会话 404）与某个会话的轮次摘要；
- `GET /api/jobs`、`GET /api/jobs/<id>/output?offset=`、`POST /api/jobs/<id>/kill`——当前会话可见的后台任务列表（实时 + 记录折叠出的历史）、按偏移读保留输出（不消耗模型游标）、代用户停止。owner 校验由任务注册表按 `x-session-id` 执行；历史任务没有输出环，输出接口返回 `unavailable`。任务页轮询 `/api/jobs`（2 秒）观察状态，因为宿主没有会话级推送通道；
- `GET /api/subagents`、`POST /api/subagents/stop`——活跃子 agent、停止；
- `GET /api/plugins`、`POST /api/plugins/reload|disable|enable|install|remove`——插件列表（含版本/状态/kind/依赖/描述）与生命周期；`install` body `{ path }` 从本地目录安装插件包，`remove` body `{ name }` 删除；页面保留列表与启停/重载，安装/删除目前走 API；
- `GET /api/status`、`GET /api/history`——宿主状态与投影后的轮次；`status.model`/`status.provider` 报告当前会话的模型选择（切换过之后不再是配置面默认值），`status.plan` 报告计划，`status.context` 在会话有估算时给出最近一步的上下文压力（`estimatedInputTokens`、`contextWindow?`、`ratio?`、`partial`）；
- `GET /api/models`——`{ schemaVersion, default, primaryRoutes, selection, providers, llmWarnings }`。`selection` 是 active 会话当前的模型选择；每次请求都会向每个已挂载 provider 的端点刷新目录，`providers` 由刷新后的 `ctx.llm.listProviders()` 投影：`[{ id, label?, configured, error?, models: [{ id, label?, contextWindow?, maxOutputTokens?, reasoningEfforts?, inputModalities?, systemPromptUpdate? }], catalogError? }]`。`models` 是最近一次成功发现的目录（刷新成功前为空数组）；某个 provider 刷新失败只记成它的 `catalogError`，不影响其它 provider。`llmWarnings` 是 active 会话的 `llm.json` 诊断（`Harness.llmWarnings`，无诊断时为空数组），客户端据此列出已挂载 provider、配置状态与模型元数据；`default`/`primaryRoutes` 仍是宿主路由；
- `GET /api/usage`——active 会话的用量：总量与按模型（token + `<home>/pricing.json` 成本）；没有价格的模型计进 `unknownCalls`，不猜金额；会话有估算时 `context` 重复 `/api/status` 的上下文压力。用量只按模型汇总——按构成节点的行已随 preset 设计一起删除；
- `POST /api/session/queue`、`GET /api/session/queue`、`DELETE /api/session/queue/<id>`——运行中排队：入队、列出未执行消息、删除尚未执行的消息；当前轮结束后按序自动执行。队列只在宿主进程内，刷新页面后从 `/api/session/queue` 重新读，宿主重启即消失；
- `POST /api/session/steer`，body `{ message }`——把消息注入正在运行的当前轮下一步，不新开一轮；没有运行中的轮时返回 `409`；
- `POST /api/session/fork`，body `{ sessionId, atSeq? }`——按事件前缀分叉；`atSeq` 含切点、可落在开放轮次中间，省略时到最近的轮次边界；
- `GET /api/tree?path=<dir>`、`GET /api/file?path=<file>`——相对 `--cwd` 的一层目录和文本文件。路径经 `realpath` 解析，越出 `--cwd` 时返回 `400`；文件必须是普通文件且不超过 1 MiB，目录列表超过 2000 条时截断并置 `truncated: true`；
- `POST /api/attachments`，body `{ mediaType, data, name? }`——按内容寻址保存图片并返回 `{ ref }`；错误按 `400`/`413`/`415` 区分（base64/形状非法、过大、类型不支持）；
- `GET /api/attachments/<sha256>`——返回存储的字节，`content-type` 取引用的 mediaType，`cache-control: immutable`；非法或缺失 id 返回 `404`；
- `GET /api/health`。

同一时刻只处理一条消息；并发 POST 返回 `409`。运行中的输入不会被丢弃：输入框普通文本走 `POST /api/session/queue` 排队到当前轮之后，`/steer <text>` 走 `POST /api/session/steer` 注入当前轮下一步；正在执行的轮数没有 SSE 推送，排队轮由客户端下一次刷新历史时补齐。

工作台「任务」页是真实数据：列出当前会话可见的后台任务（状态、输出字节数、启动与耗时），运行中的任务可打开输出弹窗（读 `/api/jobs/<id>/output`，不消耗模型游标）并停止；历史任务只显示生命周期事实，输出一栏明确说不可用。空态、加载失败与历史缺结算（`unknown`）都是真实状态，不再有种子任务或演示自动化。

工作台输入框识别 `/plan` 前缀：`/plan`、`/plan off` 只切换计划、不发给模型；`/plan <message>` 先切到计划再把剩余正文当普通消息发送（`/plan` 与 `/plan off` 不随附件发送，附件留在输入框）。计划激活时输入框上方显示提示条；`exit_plan` 的计划评审以计划卡出现在对话里，点「批准并执行」才退出计划。

## Options

| 选项 | 含义 |
|---|---|
| `--port <n>` | 监听端口，默认 4173，0 表示随机 |
| `--home <dir>` | base harness home，默认 `.harness`；非默认 profile 的数据放在 `<home>/profiles/<name>` |
| `--cwd <dir>` | 工具工作目录 |
| `--model <name>` | 本进程内嵌 hostd 时启动会话用的模型，默认 `deepseek-chat`；监督模式代理的 hostd 忽略它，route 取 `llm.json` 的 `default` |
| `--mode <id>` | 启动时打开会话的 Agent 模式 id：内置模式或 `<home>/modes/<id>.md`；默认 `react` |
| `--profile <name>` | 从 `<home>/profiles/<name>/profile.json` 选择能力 profile，默认 `default`；它的会话/设置/插件也写在同一目录 |
| `--dump-profile` | 打印解析后的 profile JSON 并以 0 退出 |
| `--title <text>` | 会话标题 |
| `--yes` | 允许 shell 命令而不审批（默认拒绝） |
| `--token <secret>` | 要求 `Authorization: Bearer`；也读 `HARNESS_WEB_TOKEN` |

## Known Limitations

- 单用户、一个 active 会话；已打开的会话留在 `SessionHost` 里，切换不重建 harness。profile 变化只重建 active 会话（session id 不变），其余缓存 harness 一起释放。loopback 绑定下 Bearer token 可选，其它绑定必须配 token；没有账号体系，也不做 TLS。
- 模型切换是会话级的：`POST /api/session/model` 写会话头并在下一次请求生效，客户端刷新后用 `/api/sessions` 里的 `provider`/`model`/`reasoningEffort` 显示；provider 未配置、模型不在目录里时切换仍会成功，错误在调用时由 `ctx.llm` 报出。存在入口 route（包括 `llm.json` 的 `default`）时，重建或恢复的 harness 取那条 route，而不是会话头里存的选择。
- 计划也是会话级的：`POST /api/session/plan` 写会话头，刷新后 `/api/sessions` 的 `plan` 可恢复；评审只走本页的审批弹层，没有浏览器连接时挂起直到超时并按拒绝处理（计划保持）。`/plan <message>` 与 `/plan` 命令都不进模型历史。
- 任务只在宿主进程里：`/api/jobs` 能列历史，但重启后输出环消失，`/output` 对历史任务返回 `unavailable`；任务页用轮询而不是推送。
- shell 审批是页面里逐次 Allow/Deny；`--yes` 自动放行。`ask_user` 没有对话框，因为宿主没有传 `ask`。
- 搜索：启动时 `TAVILY_API_KEY` 或 `SEARXNG_URL` 取第一个命中的提供 `web_search`；都没有就不注册该工具。
- 壳产物：设了 `HARNESS_DIST` 用它，否则用 supervisor 当前 release artifact 的壳；没有壳来源时启动直接报错，没有回落页。流断开不会自动重连。
- 没有 agent 树或 DAG 视图：父子关系只体现在会话下拉的分组和 Subagents 面板的 `depth`。
