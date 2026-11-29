# @new-harness/web

[English](README.md) | 中文

## Summary

harness 的 Web host：优先服务 `apps/client/dist` 的构建产物（`src/client.html` 的内联页面作为回落）、`@new-harness/host-api` 路由，以及可切换会话的 `SessionHost`。它复用 `@new-harness/base` 的 `createHarness`；服务端不再拥有页面标记。

## Usage

```sh
npm run web
npm run web -- --port 4173 --cwd ./project --home ./.harness
npm run web -- --preset coder --yes
npm run web -- --profile coder
```

打开打印出的地址。`Ctrl+C` 停止服务并释放 harness。配置 token 时用 `<url>/?token=<secret>` 打开，页面才能给 API 调用带上鉴权。

`--home` 是 *base* home（`profiles/` 的容器）。`default` 直接用它；带 `--profile <name>` 时服务端把数据根解析成 `<home>/profiles/<name>`，会话、`settings.json`、presets、modes、插件数据与 `ui-plugins/` 都和该 profile 的 `profile.json` 放在一起。`WebHostOptions.home` 保持 base home 语义；服务端用 `profileDataHome()` 做映射。

每个会话以 profile 为底，再叠加显式的 `WebHostOptions` 字段；会话 `preset` 会压过非缺省的 profile `route` 行。`--dump-profile` 只加载一次、打印后退出，不会打开端口。解析后的 profile 会作为 `profile` 传给 `createHarness`，所以它的 `bundles` 决定加载哪些 bundle 包、`compose` 给这些行打补丁；被忽略的 compose 条目在组装 harness 时以 `profile: compose: ...` 写到 stderr。`WebHostOptions.profile` 仍然是 profile *名*——服务端解析它，再传 `ResolvedProfile` 本身。

运行中的宿主会热重载 profile：启动时 `<baseHome>/profiles/<name>/profile.json` 存在的话，服务端用 `watchProfile()` 监听它，内容变化时重读 profile、以同一 session id 重建活跃 harness、让 `/api/profile` 返回新快照，并释放上一代 harness。清单坏掉或重建失败时保留旧 profile/harness，往 stderr 写 `profile: ...`，并把失败追加进 `/api/profile` 的 `warnings`——进程不退出。没有文件的 `default` 不监听，行为与之前完全一致。重载是重建而不是打补丁：JSONL 对话还在（session id 不变），但 todo 列表、已挂载的 MCP/LSP 客户端、插件运行态这类只活在内存里的会话状态会重来。

## API

- `GET /`——构建产物入口（`apps/client/dist/index.html`）；产物缺失时是内联页面。其它 GET 路径回落到入口页（SPA）；
- `GET /assets/*`、`/favicon.svg`——构建资源，按扩展名给 content-type，不需要 token；
- `GET /ui-plugins/boot.json`——合成后的 UI 插件启动图：`{ release: { version, commit }, revision, entries: [{ id, url, inject, rows, rev, external, styles }], warnings }`。条目来自 `<home>/ui-plugins/*/package.json` 的 `newHarness.client`，按 `inject` 拓扑排序；被禁用、缺失或成环的插件剔除并写 warning；`entry.rev` 是该插件的制品哈希，`external`/`styles` 从清单透传，启动图或任一制品变化时 `revision` 必变；
- `GET /ui-plugins/<dir>/<file>`——插件包内文件（两段路径，只放行 `.js`/`.mjs`/`.css`/`.json`/`.map`，模块给 `text/javascript`），响应带 `cache-control: no-store`；逃逸、包外子目录、符号链接、其它扩展名一律 `404`；
- `GET /ui-plugins/events`——SSE，插件清单或文件变化时推 `{ revision }`；页面按新图热替换插件行，只有宿主 `release` 变化才整页重载；
- `GET /client.js`、`GET /client.css`——内联客户端，仅在产物缺失时提供；
- `POST /api/chat`，body `{ "message": "..." }` 或 `{ "blocks": [...] }`——`text/event-stream`；blocks 为 `{ type: "text", text }` / `{ type: "image", attachment }`，存在时优先于 `message`：
  - `delta { text }`——流式正文；
  - `tool { name }`——一次工具调用；
  - `tool-result { content, isError }`——工具结果；
  - `approval { id, command, cwd }`——一条 shell 命令等待决定，用 `POST /api/approval { id, allow }` 回答；
  - `error { message }`——本轮失败；
  - `done { sessionId }`；
- `GET /api/session`、`POST /api/session`——当前会话，以及新建或切换；
- `GET /api/profile`——profile 快照 `{ name, revision, dir, bundles, rows, sessionRows, warnings }`：`revision` 是 `profile.json` 内容的 sha1（`default` 无文件时为空串），`bundles` 保持声明顺序，`rows`/`sessionRows` 是打过 bundle `compose`、按挂载顺序排列的行 id，`warnings` 合并 profile 解析与 compose 警告，也包含热重载失败记录。与 `/api/*` 同样需要鉴权；非 GET 返回 `405`；
- `GET /api/sessions`、`GET /api/turns`——已保存会话与某个会话的轮次摘要；
- `GET /api/modes`、`GET|DELETE /api/modes/:name`、`POST /api/modes`——列出、读取、删除、保存模式；
- `GET /api/subagents`、`POST /api/subagents/stop`、`GET|POST /api/subagents/mode`——活跃子 agent、停止、默认子模式；
- `GET /api/plugins`、`POST /api/plugins/reload|disable|enable`——插件列表与生命周期；
- `GET /api/status`、`GET /api/history`——宿主状态与投影后的轮次；
- `GET /api/models`——`{ schemaVersion, default, primaryRoutes, providers, llmWarnings }`。`providers` 由 active 会话的 `ctx.llm.listProviders()` 投影：`[{ id, label?, configured, error?, models: [{ id, label?, contextWindow?, maxOutputTokens?, reasoningEfforts?, inputModalities?, systemPromptUpdate? }] }]`；`llmWarnings` 是 active 会话的 `llm.json` 诊断（`Harness.llmWarnings`，无诊断时为空数组），客户端据此列出已挂载 provider、配置状态与模型元数据；`default`/`primaryRoutes` 仍是宿主路由；
- `GET /api/tree?path=<dir>`、`GET /api/file?path=<file>`——相对 `--cwd` 的一层目录和文本文件。路径经 `realpath` 解析，越出 `--cwd` 时返回 `400`；文件必须是普通文件且不超过 1 MiB，目录列表超过 2000 条时截断并置 `truncated: true`；
- `POST /api/attach?name=<file>`——保存旧的普通文件附件；
- `POST /api/attachments`，body `{ mediaType, data, name? }`——按内容寻址保存图片并返回 `{ ref }`；错误按 `400`/`413`/`415` 区分（base64/形状非法、过大、类型不支持）；
- `GET /api/attachments/<sha256>`——返回存储的字节，`content-type` 取引用的 mediaType，`cache-control: immutable`；非法或缺失 id 返回 `404`；
- `GET /api/health`。

同一时刻只处理一条消息；并发 POST 返回 `409`。

## Options

| 选项 | 含义 |
|---|---|
| `--port <n>` | 监听端口，默认 4173，0 表示随机 |
| `--home <dir>` | base harness home，默认 `.harness`；非默认 profile 的数据放在 `<home>/profiles/<name>` |
| `--cwd <dir>` | 工具工作目录 |
| `--model <name>` | 模型，默认 `deepseek-chat` |
| `--preset <name>` | 系统提示词预设 |
| `--profile <name>` | 从 `<home>/profiles/<name>/profile.json` 选择能力 profile，默认 `default`；它的会话/设置/插件也写在同一目录 |
| `--dump-profile` | 打印解析后的 profile JSON 并以 0 退出 |
| `--title <text>` | 会话标题 |
| `--yes` | 允许 shell 命令而不审批（默认拒绝） |
| `--token <secret>` | 要求 `Authorization: Bearer`；也读 `HARNESS_WEB_TOKEN` |

## Known Limitations

- 单用户、一个 active 会话；已打开的会话留在 `SessionHost` 里，切换不重建 harness。profile 变化只重建 active 会话（session id 不变），其余缓存 harness 一起释放。可选 Bearer token；没有账号体系，也不做 TLS。
- shell 审批是页面里逐次 Allow/Deny；`--yes` 自动放行。`ask_user` 没有对话框，因为宿主没有传 `ask`。
- 搜索：启动时 `TAVILY_API_KEY` 或 `SEARXNG_URL` 取第一个命中的提供 `web_search`；都没有就不注册该工具。
- 客户端在构建后由 `apps/client/dist` 提供（由 `apps/client` 构建），内联的 `client.js`/`client.css` 作为回落；流断开不会自动重连。
- 没有 agent 树或 DAG 视图：父子关系只体现在会话下拉的分组和 Subagents 面板的 `depth`。
