---
description: "从第一条 user 消息派生短标题，在没有显式标题时写入会话侧车元数据。"
kind: "package-reference"
---

# @new-harness/session-title

[English](README.md) | 中文

## Summary

`@new-harness/session-title` 提供 `deriveTitle(text, max)` 与 `watchAutoTitle(ctx, { home, record, persistence, onSettled?, onError })`。watcher 等第一条 `user/message`，压成一行并截断，写入会话侧车——但仅在还没有标题时。可选的 `onSettled(title | undefined)` 在这次写入落定后（写入、跳过或失败）触发一次，宿主与测试用它等待完成，不必轮询侧车。`onError` **必填**：写标题是一次没人 await 的旁路写入，失败不能变成无人处理的拒绝把宿主带走，也不能悄悄吞掉——读失败、写失败、会话写权已经交到别的实例手里，都从这里出去。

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
import { watchAutoTitle } from '@new-harness/session-title'

watchAutoTitle(ctx, { home, record, persistence })
```

`base` 在没有显式 `title` 时自动调用。

## Understand the implementation

`deriveTitle` 把空白压成单个空格、trim，超出上限（默认 60）时加 `…`。watcher 订阅 `record/append`，只处理指定 record 的第一条 `user/message`，写之前先读侧车，只有 `title` 缺失时才写。写入是异步尽力而为；失败不影响轮次。

## Further Exploration

- [`@new-harness/session-persistence-jsonl`](../persistence-jsonl/README.md)——侧车元数据与 `setTitle`。
- [`@new-harness/cli`](../../../apps/cli/README.md)——`sessions` 显示标题。

## Model Experience

### What the model sees

不看到；标题是宿主元数据。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations

- **只看第一条消息。** 很长、很含糊的第一条会得到含糊标题。
- **不做模型摘要。** 这是截断，不是生成标题。
- **异步写入。** 第一条消息后立刻崩溃可能没有标题。
- **没有重命名命令。** 改标题要编辑侧车或用 `--title`。
- **不去重。** 两条相同首条消息会得到相同标题。

## Dev Note

这个包存在，是为了让 base 不内嵌标题策略。想要 AI 生成标题的宿主可以替换 watcher，而不用动持久化。
