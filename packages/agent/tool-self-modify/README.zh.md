---
description: "self_modify 工具：把改动交给候选 worktree 里的子 agent，再经 supervisor 控制面 keep 或 cancel 候选。"
kind: "package-reference"
---

# @new-harness/tool-self-modify

[English](README.md) | 中文

## Summary

`@new-harness/tool-self-modify` 在 `ctx.tools` 上声明三个工具——`self_modify`、`self_modify_keep`、`self_modify_cancel`——通过 HTTP 驱动 `HARNESS_SUPERVISOR_URL` 指向的 supervisor 控制面。它自己不改代码：`self_modify` 把 instruction 发过去，supervisor 提交候选 worktree、从那条提交构建候选，父 agent 查看 preview 地址后 keep 或 cancel。keep 先过 supervisor 的门槛、把提交落回 live 分支、再切指针；不产生产物的改动（文档、测试、脚本）直接落回并返回 `kind: "source"`。没有 `HARNESS_SUPERVISOR_URL` 时这三个工具根本不声明，独立 hostd 不会向模型提供它没有的控制面。

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations](#known-limitations)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

```text
import { SelfModifyTool } from '@new-harness/tool-self-modify'

new SelfModifyTool(ctx, { selection: { provider: 'deepseek', model: 'deepseek-chat' } })
```

`selection` 只是子 agent 的默认值；`self_modify` 每次调用都可以覆盖 `provider` / `model`。`hostd` 只在自己被 supervisor 托管时（`HARNESS_SUPERVISOR_URL` 已设置）挂载这三个工具，挂载失败会写日志而不是悄悄吞掉。

`self_modify` 接受 `{ instruction, label?, provider?, model? }`，返回 `outcome: "candidate-ready"` 的 JSON：worktree id、候选种类（`world`、`shell` 或 `full`）、candidate id、`previewUrl`，`world` 与 `full` 候选还带 `hostdUrl`。子 agent 只改了不产生产物的文件时返回 `outcome: "source-landed"` 和落回的提交。`self_modify_keep` 与 `self_modify_cancel` 接受 `{}`。

## Understand the implementation

三个工具走同一个 `call()`：向 `${HARNESS_SUPERVISOR_URL}${path}` POST JSON，超时 30 分钟。这个数是预算不是猜的：supervisor 给子 agent 20 分钟、构建 3 分钟，再加候选冻结、启动与预览健康检查。更短的超时会把合法的长构建掐断，而超时不能靠重试“修好”。

只有完全没拿到 HTTP 响应的失败才重试：最多三次，退避 200ms、400ms。它只覆盖短暂的连接抖动。supervisor 重启不丢候选：启动时会恢复 `state.candidate`——shell 候选重新起只读预览，world 候选重新 boot 候选 hostd 并起读写预览；只有恢复不了的候选才会被清理并记 `candidate-recovery-failed`。所以重启后 `/candidate` 通常还是同一个候选，工具只报告读到的状态，不声称候选是自己活下来的。

`TimeoutError` 与 `AbortError` 不重试：30 分钟超时说明请求早已送达，重发 `self-modify` 可能再建一个候选。

supervisor 一旦给出应答，工具就不会自己重发写请求：

- `200` 原样交给模型（`candidate-ready` / `kept` / `cancelled`）。
- `409` 表示“可能已经发生了，只是响应丢了”。工具不重试、也不报一句失败：它读 `GET /status` 与 `GET /candidate`，返回 `outcome` 加真实状态：
  - `candidate-exists` — `/candidate` 里有候选，说明前一次 `self_modify` 已被处理；
  - `applied` — keep：候选没了且 `current.releaseId` 就是本工具建的那个 release；cancel：候选没了且本工具确实建过候选；
  - `not-applied` — 候选还在，说明 keep/cancel 没跑；
  - `unknown` — 状态本身没读成（`stateError` 带原因），或没有任何证据能判定。只有 `unknown` 报成工具错误。
- 其它 4xx/5xx 是明确的拒绝：`supervisor refused (<code>): <message>`，不重试、不读回。

重试用尽时报 `cannot reach supervisor at <url> after N attempt(s): <cause>`，原因不会被吞成空结果。supervisor 的错误体按 `{ error: { code, message } }` 读；没有这个形状时用 HTTP 状态码当 code（`http-<status>`）。

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md) — 工具如何声明与执行。
- [`apps/supervisor`](../../../apps/supervisor) — 拥有 `/self-modify` 与候选生命周期的进程。
- [`apps/hostd`](../../../apps/hostd/README.md) — 被托管时挂载这三个工具的宿主。

## Model Experience

### What the model sees

三条工具说明：`self_modify` 讲清它只在候选 worktree 里改、live 工作区与 live 分支到 `self_modify_keep` 之前都不动、之后必须调 `self_modify_keep` 或 `self_modify_cancel`。结果是一小段 JSON，模型读 `previewUrl`/`hostdUrl` 决定下一步。

### Token effect

工具正文只有一个小 JSON；子 agent 的工作发生在 supervisor 后面，不进父上下文。

### KV Cache effect

对子侧没有影响：子 agent 在候选 worktree 里有自己的会话。

## Known Limitations

- **只有 supervisor 这一个后端。** 没有本地兜底：没有 `HARNESS_SUPERVISOR_URL` 就没有这三个工具。
- **重启会恢复候选，恢复不了才报告失败。** 启动时 supervisor 重开预览（shell）或重新 boot 候选 hostd 再开预览（world）；恢复不了的候选被清理并记 `candidate-recovery-failed`。工具不会为了“拿回一个候选”去重发 `self_modify`：丢了的候选就是丢了，模型会被告知。
- **重试可能多起一个子 agent。** 如果 `self-modify` 请求还在跑时响应丢了，重发的请求会另起一个 worktree/子 agent。两者最后都去建候选，supervisor 只保留一个（另一个被 `candidate-exists` 拒绝），但被拒那个的 worktree 成了孤儿。控制面没有请求 id 可去重，这是自动重试的真实代价，工具不掩饰。
- **重试与超时都不可配置。** 重试次数、退避与控制超时都是模块常量，宿主无法改。
- **没有流式进度。** 调用在候选建好或失败时才返回。
- **模型不能取消。** 30 分钟超时是唯一的边界，模型无法中止正在跑的构建。

## Dev Note

重试、409 读回与载荷形状都只在 `call()` + `conflictResult()` 一处，所以 `keep` 与 `cancel` 自动继承；没有按工具分的重试开关。是否可重试由 `ControlUnreachableError.retryable` 决定，它在捕获 fetch 失败的地方赋值，也是唯一知道「哪些错误表示端点不在」的地方。409 读回刻意只对 409 生效：400/5xx 语义明确，原样上抛，不套一层状态快照。
