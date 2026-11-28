---
description: "provider 中间件：只在首个事件产出前重试流。"
kind: "package-reference"
---

# @new-harness/llm-retry

[English](README.md) | 中文

## Summary

`@new-harness/llm-retry` 包装任意 `LlmProvider`。如果内部流在产出第一个事件之前抛错，就按指数退避重试；一旦已经产出事件，失败直接抛出，不重试。`retryFactory` 把同样的行为套到 `ProviderFactory` 上。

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
import { createRetryingProvider, retryFactory } from '@new-harness/llm-retry'

const provider = createRetryingProvider(inner, { retries: 2, baseDelayMs: 250 })
const factory = retryFactory(makeProvider, { retries: 2 })
```

`base` 暴露 `retries`；CLI 暴露 `--retries <n>`。

## Understand the implementation

包装器记录是否已经产出事件。出错时：已产出、次数用尽或 signal 已取消就 rethrow；否则增加 attempt、调用 `onRetry`、等待 `baseDelayMs * 2^(attempt-1)`（可取消），再重新打开内部流。这样保留流式输出、避免重复内容，代价是流中失败不重试。

## Further Exploration

- [`@new-harness/llm`](../../core/llm/README.md)——provider 接口。
- [`@new-harness/base`](../../bundle/base/README.md)——`retries` 选项。
- [`@new-harness/llm-deepseek`](../deepseek/README.md)——可包装的 provider。

## Model Experience

### What the model sees

不看到；重试发生在请求的第一个事件到达 loop 之前。

### Token effect

失败尝试仍可能计费；成功尝试正常。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **不重试流中失败。** 一旦增量可见，失败直接上报。
- **不区分错误类型。** 限流、鉴权、瞬时错误都会重试。
- **固定指数退避。** 没有 jitter 或 Retry-After。
- **没有熔断。**
- **超时由调用方负责。** 包装器不新增超时。

## Dev Note

重试属于 provider 中间件：loop 保持一条干净的错误路径，不同的 provider 后端可以自选重试策略。
