---
description: "独立本地 hostd：一个 home 的 record log、session 视图与 capability daemon 的唯一写者；Web/TUI 是客户端。"
kind: "application-reference"
---

# @new-harness/hostd

[English](README.md) | 中文

## 摘要

`hostd` 是一个 harness home 的长期宿主进程。它拥有 append-only record log、session 视图与 capability daemon；浏览器壳与终端壳连接它，不各自创建第二个宿主。

## 目录

- [使用](#使用)
- [实现](#实现)
- [失败路径](#失败路径)
- [已知限制](#已知限制)

<a id="使用"></a>
## 使用

```text
npx tsx apps/hostd/src/bin.ts --home <home> --port 4391
```

启动后写 `<home>/records/daemon.json`；同一 home 已有活着的 hostd 时拒绝启动。

<a id="实现"></a>
## 实现

- 一个 home 一个单写者：启动取 pid 锁；活进程占用时明确拒绝。
- 启动 fold `records/capabilities.jsonl`；坏 record 启动失败；末尾半行原子修复。
- preview/keep/cancel/confirm/state/action 都是 record 事件；session 是视图，不是存储单位。
- Web（`apps/web`）是静态壳与代理；TUI 直连。发现来源是 `<home>/records/daemon.json`。
- keep/confirm 必须带一次性手势 token，绑定 record/activation/action/args；`--yes` 不能生成。
- 模型配置按单个 provider 走 `GET /api/llm`（provider 列表、生效端点、掩码 key、目录）与 `PUT /api/llm`。保存时先用注册表同一套规则校验，再原子写 `<home>/llm.json`，经 `ctx.llm.configure()` 立即生效并刷新目录，新端点的模型因此出现在同一次响应里。key 存在 `apiKey` 下且与 `apiKeyEnv` 互斥；离开进程的只有掩码。文件按 POSIX 权限 `0600` 创建；Windows 上 Node 无法表达 POSIX 权限位（`chmod` 只切只读位），密钥文件的私密性完全等同 `<home>` 目录的 ACL：home 在用户目录内时继承用户私有 ACL，home 落在共享目录（例如机器级临时目录）时其他本地用户可读。存 key 时把 home 放在用户目录内。
- 部署默认模型也在同一个文件里：顶层 `default: { provider, model }` 是入口没有显式 `route` 时的 route——supervisor 托管的 hostd 拿不到 `--model`，部署就在这里钉模型。没有 `default` 时 route 仍是 `deepseek / deepseek-chat`。`GET /api/llm` 用 `default` 报告它，文件里没有时省略该字段；`PUT /api/llm` 接受 `{ "default": { "provider", "model" } }` 或 `{ "default": null }`，也可以和 provider 字段同一次提交。保存后的 `default` 立即成为 route，运行中的会话经 `selectModel()` 跟过去，下一条消息就用新模型；清掉 `default` 只恢复入口/profile 的回落。`default.provider` 必须是已挂载的 provider，`default.model` 必须是非空字符串。

<a id="失败路径"></a>
## 失败路径

- 另一个活 hostd：启动拒绝并报占用 pid。
- 坏 record：启动拒绝并报 record 路径与事件位置。
- hostd 不在：Web API 返回 503；TUI 报 `daemon-unavailable`；都不偷偷起第二个写者。
- 手势 token 过期：403；重放或换绑定失败。
- `PUT /api/llm` 的 provider 未知（包括 `default.provider`）、`baseURL` 不是 `http(s)`、`default.model` 为空、或同时给了 `apiKey` 与 `apiKeyEnv`：400，文件不动。`llm.json` 不是合法 JSON 时 500 且不覆盖，手写的文件不会被悄悄替换。
- `llm.json` 的 `default` 指向未挂载的 provider、或 model 为空：不阻塞启动，该字段被丢掉，原因进 `llmWarnings`，route 回落到 `deepseek / deepseek-chat`；其它 provider 条目照常生效。

<a id="已知限制"></a>
## 已知限制

- 只有 Windows 的 handler 有 OS 级网络隔离；其它平台限制读写/spawn，但无法在 OS 层阻断网络。
- app 壳不存在。
