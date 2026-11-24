---
description: "从会话 record 事件投影每轮摘要；老会话没有 turn/step 事件时按 user 消息回退。"
kind: "package-reference"
---

# @new-harness/session-projection

[English](README.md) | 中文

## Summary

`@new-harness/session-projection` 把 record 事件日志变成每轮摘要：起止 seq、输入、步数、结果、工具调用数、失败的模型尝试数、存在 usage 时的输入/输出 token 总数，以及最后一条 assistant 回复。它消费持久化的 `turn/*`、`step/*` 事件；只有消息的老会话退回按 `user/message` 分轮。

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
//    outcome: 'completed', toolCalls: 1, reply: 'done' }]
```

CLI：

```sh
npm run chat -- turns <id>
```

## Understand the implementation

只要存在 `turn/start`，投影就沿生命周期事件走：`turn/start` 打开摘要，`step/start` 记录最大 index，`step/end` 累加工具调用，`assistant/attempt` 统计失败的模型尝试，`assistant/message` 记录回复并累加 usage，`turn/end` 用 outcome 与 steps 关闭。未闭合的轮会返回 `steps`，但没有 `outcome`/`endSeq`。没有任何 `turn/start` 时，按 `user/message` 分组，并附上随后的 assistant 文本，生命周期字段留空。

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
- **没有重试/attempt 事件。** 失败的模型尝试还没有建模。
- **老会话丢生命周期字段。** 步数与结果不可用。
- **线性扫描。** 每次调用都重读全部事件。
- **不缓存。** 宿主可以按最后 seq 自行 memo。

## Dev Note

这是 durable turn 事件的第一个消费者：它证明这些事件离开 loop 也有用，并给 CLI 一个不只是“最终消息”的回放视图。
