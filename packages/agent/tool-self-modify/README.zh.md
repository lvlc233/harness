---
description: "self_modify 工具：把改动交给候选 worktree 里的子 agent，再经 supervisor 控制面 keep 或 cancel 候选。"
kind: "package-reference"
---

# @new-harness/tool-self-modify

[English](README.md) | 中文

## Summary

`@new-harness/tool-self-modify` 在 `ctx.tools` 上声明三个工具——`self_modify`、`self_modify_keep`、`self_modify_cancel`——通过 HTTP 驱动 `HARNESS_SUPERVISOR_URL` 指向的 supervisor 控制面。它自己不改代码：`self_modify` 把 instruction 发过去，supervisor 建候选 worktree 与候选，父 agent 查看 preview 地址后 keep 或 cancel。没有 `HARNESS_SUPERVISOR_URL` 时这三个工具根本不声明，独立 hostd 不会向模型提供它没有的控制面。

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

`self_modify` 接受 `{ instruction, label?, provider?, model? }`，返回 `outcome: "candidate-ready"` 的 JSON：worktree id、candidate id、`previewUrl`，`world` 候选还带 `hostdUrl`。`self_modify_keep` 与 `self_modify_cancel` 接受 `{}`。

## Understand the implementation

三个工具走同一个 `call()`：向 `${HARNESS_SUPERVISOR_URL}${path}` POST JSON，超时 20 分钟，因为候选构建可能真的那么久。

没有拿到任何 HTTP 响应的失败会重试：最多三次尝试，退避 200ms、400ms。这让 supervisor 短暂重启不会因为第一次连接被拒就让整轮失败。`TimeoutError` 与 `AbortError` 不重试——20 分钟超时说明请求早已送达，重发 `self-modify` 可能再建一个候选。只要 supervisor 给出了应答，那次应答就是最终结果：4xx/5xx 变成 `supervisor refused (<code>): <message>`，不再重试，所以 `409 busy` 会作为拒绝交给模型，而不是变成重试风暴。重试用尽时报 `cannot reach supervisor at <url> after N attempt(s): <cause>`，原因不会被吞成空结果。

supervisor 的错误体按 `{ error: { code, message } }` 读；没有这个形状时用 HTTP 状态码当 code（`http-<status>`）。空响应体解析成 `undefined`，`keep` 路径据此给出 `current: undefined`，不编一个值。

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md) — 工具如何声明与执行。
- [`apps/supervisor`](../../../apps/supervisor) — 拥有 `/self-modify` 与候选生命周期的进程。
- [`apps/hostd`](../../../apps/hostd/README.md) — 被托管时挂载这三个工具的宿主。

## Model Experience

### What the model sees

三条工具说明：`self_modify` 讲清它只在候选 worktree 里改、不动 live 工作区、之后必须调 `self_modify_keep` 或 `self_modify_cancel`。结果是一小段 JSON，模型读 `previewUrl`/`hostdUrl` 决定下一步。

### Token effect

工具正文只有一个小 JSON；子 agent 的工作发生在 supervisor 后面，不进父上下文。

### KV Cache effect

对子侧没有影响：子 agent 在候选 worktree 里有自己的会话。

## Known Limitations

- **只有 supervisor 这一个后端。** 没有本地兜底：没有 `HARNESS_SUPERVISOR_URL` 就没有这三个工具。
- **重试有界且不看语义。** 网络失败对 `self-modify` 也重试，所以「supervisor 已收下请求但超时没回」不重试，而「连接被拒、请求没送达」重试。被重试的 `self-modify` 若其实已被接收，会留下一个没人引用的候选；`self_modify_cancel` 只取消最新的候选。
- **没有流式进度。** 调用在候选建好或失败时才返回。
- **模型不能取消。** 20 分钟超时是唯一的边界，模型无法中止正在跑的构建。

## Dev Note

重试只写在 `call()` 一处，所以 `keep` 与 `cancel` 自动继承；没有按工具分的重试开关。是否可重试由 `ControlUnreachableError.retryable` 决定，它在捕获 fetch 失败的地方赋值，也是唯一知道「哪些错误表示端点不在」的地方。
