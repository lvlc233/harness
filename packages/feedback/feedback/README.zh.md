---
description: "把用户反馈追加到 <home>/feedback.jsonl，并注册 feedback 工具，支持 1–5 评分。"
kind: "package-reference"
---

# @new-harness/feedback

[English](README.md) | 中文

## Summary

`@new-harness/feedback` 把反馈追加到 `<home>/feedback.jsonl`，并注册 `feedback` 工具。每行是 `{ at, sessionId?, message, rating? }`；读取时跳过坏行。工具校验非空消息与可选 1–5 整数评分。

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
import { appendFeedback, mountFeedbackTool, readFeedback } from '@new-harness/feedback'

await appendFeedback(home, 'clear answer', { sessionId, rating: 5 })
await readFeedback(home)
mountFeedbackTool(ctx, { home, sessionId })
```

工具参数 `{ message, rating? }`。

## Understand the implementation

`appendFeedback` trim 消息，记录 `Date.now()`（测试可注入），追加一行 JSON。`readFeedback` 按文件顺序返回，静默跳过无法解析或缺少数值 `at`/字符串 `message` 的行。工具校验失败经 tools 注册表变成 `isError`。

## Further Exploration

- [`@new-harness/cli`](../../../apps/cli/README.md)——chat 里可用该工具。
- [`@new-harness/storage`](../../storage/storage/README.md)——原子 JSON 文件，另一种格式。

## Model Experience

### What the model sees

一个 `feedback` 工具和带时间戳的确认；不会要求它读回文件。

### Token effect

一次工具调用。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只追加。** 不去重、不编辑、不删除。
- **没有分析。** 不聚合评分、不导出报告。
- **session id 不校验。** 不对照已保存会话。
- **不上传。** 反馈留在本地。
- **由模型触发。** 除非宿主加直接按钮，用户得让模型记录。

## Dev Note

反馈刻意是一个极小的追加日志：够收集信号，但不做成产品分析管线。宿主可以直接读文件。
