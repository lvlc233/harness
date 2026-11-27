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

- `GET /`——内联聊天页；
- `POST /api/chat`，body `{ "message": "..." }`——`text/event-stream`：
  - `delta { text }`——流式正文；
  - `tool { name }`——一次工具调用；
  - `tool-result { content, isError }`——工具结果；
  - `error { message }`——本轮失败；
  - `done { sessionId }`。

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

- 单会话、单用户、无鉴权；默认只绑定 `127.0.0.1`。
- 没有审批 UI；除非 `--yes`，shell 一律拒绝。
- 没有 `ask_user`；没有对话框。
- 启动时若设置 `TAVILY_API_KEY`，则启用 `web_search`。
- 没有会话选择器或恢复按钮。
- 断开连接会取消当前轮，但页面不会自动重连。
