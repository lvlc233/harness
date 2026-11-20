# New Harness

核心体验是不同 agent 模式之间的切换：在我们的 harness 里快速构建不同的体验，而不是快速构建不同的 harness。

- 构成：[docs/harness.md](docs/harness.md)
- 哲学：[docs/Philosophy.md](docs/Philosophy.md)
- 仓库归属：[docs/repository-boundary.md](docs/repository-boundary.md)

## 现在有什么

- `src/harness/assembly.ts` 装配：一串插件挂上、卸下、按名字覆盖、整串换掉。cordis 只在这个文件里出现。
- `src/agent/` 模式：`agentMode()` 每轮读日志、问模型、跑工具、写回日志，可边跑边报增量；`answerMode()` 只看历史、不调工具。`agent` 这个名字交出一次 turn。
- `src/sandbox/` sandbox：一个受控的位置（读、写、列、跑），本机目录是其中一种。
- `src/tools/` 工具：一项能力（注册表：声明与调用）加三个文件工具；文件工具不碰文件系统，只通过 sandbox 做事。
- `src/skills/` skill：一项能力（列摘要、按名字取正文）加一个读目录的来源，外加 `read_skill` 工具。
- `src/storage/` 存储：会话日志（条目、一轮的开始、用量、错误、打断、折叠；都带序号、时间、模式），内存与文件两种介质。
- `src/providers/` 供应商：一次请求、一次回复；三条线路协议（Responses、Chat Completions、Anthropic Messages），流式、用量、重试、额度观测。

- `src/ui/` 界面：一个页面 + 一个本地服务，照着会话日志画；换模式就是换装配的那一行。
- `src/cli/` 入口：按环境变量装一套东西，在会话里走一轮。接起来用的，不是界面。

## 跑一轮

需要模型凭据：

```powershell
$env:HARNESS_PROVIDER="openai-chat"   # 或 openai-responses / anthropic
$env:HARNESS_MODEL="..."
$env:HARNESS_API_KEY="..."
npm run harness -- run "看一眼这个项目"
```

- `--session <id>` 接着说同一段历史，不给就新开一个；会话 id 会打出来。
- `--mode agent|answer` 选模式；`--dir <path>` 换日志目录；`HARNESS_SKILLS` 指一个 skill 目录。
- 回答边跑边打；结束时打出会话 id、日志目录和这一场的总用量。

## 界面

```powershell
npm run ui
```

开在 `http://127.0.0.1:8787`（`HARNESS_PORT` 可改）。左边是会话，右边是一轮一轮：人说的、agent 说的、调了什么工具、拿了什么回来、用量、出错、打断、折叠都摊在同一处。顶上选模式，换模式走的是整串替换；没配模型时只能看不能发。

## 开发

```powershell
npm run check
npm test
```

`old/` 是迁移前的完整副本，不参与编译，也不要改。
