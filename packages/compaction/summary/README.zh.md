---
description: "基于模型的压缩：把旧前缀摘要成一条 user 消息，保留最近消息；失败时回退确定性压缩。"
kind: "package-reference"
---

# @new-harness/compaction-summary

[English](README.md) | 中文

## Summary

`@new-harness/compaction-summary` 导出 `createSummarizingCompactor({ llm, route, maxChars, keepRecentMessages, summaryMaxChars })`。历史超预算时，它找到最近的 user 消息边界，让模型摘要之前的全部内容，返回 `[summary, ...recent]`。模型调用失败时退回 `@new-harness/compaction-basic` 的确定性行为。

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
import { createSummarizingCompactor } from '@new-harness/compaction-summary'

const compact = createSummarizingCompactor({ llm: ctx.llm, route, maxChars: 24_000 })
```

在 `base` 里：

```ts
await createHarness({ compaction: 'summary' })
```

## Understand the implementation

压缩器按正文加 assistant 工具调用名/参数估算大小。未超预算时原样返回，不调用模型。否则从 `length - keepRecentMessages` 开始向后找 `user` 消息，使旧前缀是完整历史、最近窗口不会以孤立 tool 结果开头。请求是系统指令加旧消息；回复截到 `summaryMaxChars`，变成一条带 `[Summary of earlier conversation]` 前缀的 user 消息。空回复、没有 user 边界或任何抛错都走确定性回退。

## Further Exploration

- [`@new-harness/compaction-basic`](../basic/README.md)——确定性回退。
- [`@new-harness/loop`](../../agent/loop/README.md)——`compact` 在这里运行（可以是异步）。

## Model Experience

### What the model sees

一条摘要前缀 user 消息，后面是原样的最近消息。摘要请求本身不进入会话历史。

### Token effect

用有界摘要换掉旧 token；发生压缩时会多一次模型请求。

### KV Cache effect

摘要替换掉旧前缀；后续轮次从新前缀开始缓存。

## Known Limitations and Deferred Work

- **只摘一次。** 超长会话没有迭代/层级摘要。
- **摘要可能丢细节。** prompt 要求保留决策/路径/任务，但由模型决定。
- **没有引用。** 摘要不引用原消息 id。
- **不重试。** 失败直接回退。
- **使用同一路由。** 没有更便宜的摘要模型。

## Dev Note

压缩器是函数，loop 保持无策略。它只需要结构化的 `call()` 接口，因此不用真实 provider 也能测试。
