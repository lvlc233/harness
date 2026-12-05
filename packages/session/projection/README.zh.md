---
description: "从会话 record 的生命周期事件投影每轮摘要；没有 turn/start 的日志直接报错，不按消息分轮。"
kind: "package-reference"
---

# @new-harness/session-projection

[English](README.md) | 中文

## Summary

`@new-harness/session-projection` 把 record 事件日志变成每轮摘要：起止 seq、输入、步数、结果、工具调用数、失败的模型尝试数、存在 usage 时的输入/输出 token 总数，以及最后一条 assistant 回复。它消费持久化的 `turn/*`、`step/*` 事件；没有 `turn/start` 的日志以点名错误拒绝，不按 user 消息分组。每轮摘要还带一份事件切片供 UI 回放，其中已过滤掉只服务审计的 `request/snapshot`——record 里保留，切片里没有。切片保留 `request/header`、工具结果、attempt 与 usage 事实，所以消费方能回放工具卡与错误，而看不到只用于重建请求的快照。

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

```text
import { projectTurns } from '@new-harness/session-projection'

const turns = projectTurns(events)
// [{ turn: 1, startSeq: 0, endSeq: 8, input: 'do it', steps: 2,
//    outcome: 'completed', toolCalls: 1, reply: 'done',
//    events: [...本轮事件，已去掉 request/snapshot...] }]
```

CLI：

```sh
npm run chat -- turns <id>
```

`events` 切片是 UI 的回放面：保留消息事件、header、工具结果、attempt 与生命周期标记，去掉 `request/snapshot`。后者是 loop 的审计与重建材料——从日志重建一次模型请求需要它，但页面重放文本、工具卡与错误用不到；把它塞进每次 history 响应，等于把模型可见输入再发一遍。

## Understand the implementation

投影沿生命周期事件走：`turn/start` 打开摘要，`step/start` 记录最大 index，`step/end` 累加工具调用，`assistant/attempt` 统计失败的模型尝试，`assistant/message` 记录回复并累加 usage，`turn/end` 用 outcome 与 steps 关闭。未闭合的轮会返回 `steps`，但没有 `outcome`/`endSeq`。空日志返回 `[]`；有事件却没有 `turn/start` 才是错误。生命周期事件缺字段或字段不是数字时报出带 seq 的错误，所以坏日志直接失败，不会得到 `NaN`。第一条 `turn/start` 之前的事件不属于任何轮，也不进任何切片。

## Further Exploration

- [`@new-harness/session-persistence-jsonl`](../persistence-jsonl/README.md)——`readSessionEvents`。
- [`@new-harness/loop`](../../agent/loop/README.md)——写入生命周期事件。
- [`@new-harness/cli`](../../../apps/cli/README.md)——`turns` 命令。

## Model Experience

### What the model sees

不看到；投影是宿主/读侧视图。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只有摘要。** 没有 request header、模型路由、usage 或逐步细节。
- **事件切片是过滤过的。** `request/snapshot` 被刻意去掉；需要 loop 请求快照的消费方要直接读 record（`@new-harness/loop` 的 `replayRequests()`）。
- **attempt 只计数，不展开。** `assistant/attempt` 事件只把该轮的 `attempts` 加一；切片不暴露每次 attempt 的 code，也不按重试分组。
- **老会话丢生命周期字段。** 步数与结果不可用。
- **线性扫描。** 每次调用都重读全部事件。
- **不缓存。** 宿主可以按最后 seq 自行 memo。

## Dev Note

这是 durable turn 事件的第一个消费者：它证明这些事件离开 loop 也有用，并给 CLI 一个不只是“最终消息”的回放视图。UI 事件面也在这里定义：只服务审计的事件在这一层过滤，而不是在 loop 或 web 宿主里压掉。
