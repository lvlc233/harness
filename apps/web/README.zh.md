# @new-harness/web

[English](README.md) | 中文

## Summary

harness 的 Web host：静态客户端（`src/client.html`）、`@new-harness/host-api` 路由，以及可切换会话的 `SessionHost`。它复用 `@new-harness/base` 的 `createHarness`；服务端不再拥有页面标记。

## Usage

```sh
npm run web
npm run web -- --port 4173 --cwd ./project --home ./.harness
npm run web -- --preset coder --yes
```

打开打印出的地址。`Ctrl+C` 停止服务并释放 harness。配置 token 时用 `<url>/?token=<secret>` 打开，页面才能给 API 调用带上鉴权。

## API

- `GET /`——内联聊天页；`GET /client.js`、`GET /client.css`——静态客户端；
- `POST /api/chat`，body `{ "message": "..." }`——`text/event-stream`：
  - `delta { text }`——流式正文；
  - `tool { name }`——一次工具调用；
  - `tool-result { content, isError }`——工具结果；
  - `approval { id, command, cwd }`——一条 shell 命令等待决定，用 `POST /api/approval { id, allow }` 回答；
  - `error { message }`——本轮失败；
  - `done { sessionId }`；
- `GET /api/session`、`POST /api/session`——当前会话，以及新建或切换；
- `GET /api/sessions`、`GET /api/turns`——已保存会话与某个会话的轮次摘要；
- `GET /api/modes`、`GET|DELETE /api/modes/:name`、`POST /api/modes`——列出、读取、删除、保存模式；
- `GET /api/subagents`、`POST /api/subagents/stop`、`GET|POST /api/subagents/mode`——活跃子 agent、停止、默认子模式；
- `GET /api/plugins`、`POST /api/plugins/reload|disable|enable`——插件列表与生命周期；
- `POST /api/attach?name=<file>`——保存附件；
- `GET /api/health`。

同一时刻只处理一条消息；并发 POST 返回 `409`。

## Options

| 选项 | 含义 |
|---|---|
| `--port <n>` | 监听端口，默认 4173，0 表示随机 |
| `--home <dir>` | harness home，默认 `.harness` |
| `--cwd <dir>` | 工具工作目录 |
| `--model <name>` | 模型，默认 `deepseek-chat` |
| `--preset <name>` | 系统提示词预设 |
| `--title <text>` | 会话标题 |
| `--yes` | 允许 shell 命令而不审批（默认拒绝） |
| `--token <secret>` | 要求 `Authorization: Bearer`；也读 `HARNESS_WEB_TOKEN` |

## Known Limitations

- 单用户、一个 active 会话；已打开的会话留在 `SessionHost` 里，切换不重建 harness。可选 Bearer token；没有账号体系，也不做 TLS。
- shell 审批是页面里逐次 Allow/Deny；`--yes` 自动放行。`ask_user` 没有对话框，因为宿主没有传 `ask`。
- 搜索：启动时 `TAVILY_API_KEY` 或 `SEARXNG_URL` 取第一个命中的提供 `web_search`；都没有就不注册该工具。
- 客户端直接以源码提供（`client.js`、`client.css`），没有构建步骤；流断开不会自动重连。
- 没有 agent 树或 DAG 视图：父子关系只体现在会话下拉的分组和 Subagents 面板的 `depth`。
