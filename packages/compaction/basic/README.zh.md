---
description: "确定性历史压缩：在字符预算内裁剪旧 tool 结果、截断长消息、丢弃最旧前缀，不调用模型。"
kind: "package-reference"
---

# @new-harness/compaction-basic

[English](README.md) | 中文

## Summary

`@new-harness/compaction-basic` 导出 `compactMessages(messages, options)`。历史超过 `maxChars` 时，先把旧 tool 结果换成占位，再截断旧消息正文，最后把最旧的前缀整段丢弃并插入省略标记。最近消息保持完整，tool 调用配对不破坏，也不调用模型。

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
import { compactMessages } from '@new-harness/compaction-basic'

const compacted = compactMessages(messages, {
  maxChars: 24_000,
  keepRecentMessages: 8,
  truncateTo: 200,
})
```

`messages` 是 `LlmMessage`；不需要压缩时返回原数组。

## Understand the implementation

1. **预算检查**——大小是正文长度加 assistant 的工具调用名与参数。未超预算原样返回。
2. **裁剪 tool**——旧的 tool 消息变成 `[tool result pruned: N chars]`，保留 `toolCallId`，provider 仍能看到每个调用都有结果。
3. **截断**——旧的非 tool 消息保留头尾，并标出省略字符数。
4. **丢弃前缀**——仍超预算时从最旧的开始丢，直到回到预算内；开头若剩孤立 tool 也一并丢掉，并在最前面插入一条 user 标记 `[Earlier conversation omitted: N messages]`。

## Further Exploration

- [`@new-harness/loop`](../../agent/loop/README.md)——组装前应用 `LoopBinding.compact`。
- [`@new-harness/base`](../../bundle/base/README.md)——用 `maxHistoryChars` 接入本包。

## Model Experience

### What the model sees

同样的对话形状，但旧 tool 结果被替换、旧长消息被缩短，或最前面多一条省略标记。最近消息与所有 tool 调用 id 保留。

### Token effect

历史有界；预算是字符估算，不是 provider token。

### KV Cache effect

旧内容一旦被改，从第一条被改消息起的前缀缓存失效。

## Known Limitations and Deferred Work

- **没有摘要。** 不调用模型改写；丢掉的内容就是丢了。
- **字符预算不是 token。** 估算是 provider 无关的近似值。
- **最近窗口按条数。** 几条巨大的最近消息仍可能超预算。
- **只保证协议形状。** 结果在结构上合法，不代表语义充分。

## Dev Note

压缩是纯函数，loop 与测试不需要 service 就能调用。以后要模型摘要，可以加一个同签名的函数替换。
