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
- `src/storage/` 存储：会话日志（条目、一轮的开始、用量、错误、折叠；都带序号、时间、模式），内存与文件两种介质。
- `src/providers/` 供应商：一次请求、一次回复；三条线路协议（Responses、Chat Completions、Anthropic Messages），流式、用量、重试、额度观测。

## 开发

```powershell
npm run check
npm test
```

`old/` 是迁移前的完整副本，不参与编译，也不要改。
