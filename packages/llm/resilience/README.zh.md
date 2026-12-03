---
description: "provider 中间件：全局并发/每分钟请求限流，以及只在首个事件前生效的跨 provider fallback。"
kind: "package-reference"
---

# @new-harness/llm-resilience

[English](README.md) | 中文

## Summary

`@new-harness/llm-resilience` 给 `ProviderFactory` 加两个中间件。`limitProvider` 限制同时开始的调用数与每分钟开始数（`concurrency`、`requestsPerMinute`），超限排队而不是拒绝；`createLimiter` 让多个工厂共享同一份配额。`fallbackProvider` 只在主 provider **产出第一个事件之前**失败时切到声明的备用 provider；已经产出事件之后的失败原样透传。两者都不改 `LlmProvider` 接口、不改事件形状，没有配置时行为完全不变。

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
import { createLimiter, fallbackProvider, limitProvider } from '@new-harness/llm-resilience'

const limited = limitProvider(factory, { concurrency: 2, requestsPerMinute: 60 })
const chain = fallbackProvider(primary, [
  { provider: 'openai', model: 'gpt-4o', factory: openaiFactory },
], { on: 'error-and-abort' })
```

`base` 不直接调这些包装：配置写在 `<home>/llm.json`，由 `@new-harness/bundle-core` 在挂载 provider 时套上。

```json
{
  "schemaVersion": 1,
  "limits": { "concurrency": 2, "requestsPerMinute": 60 },
  "fallback": [{ "provider": "deepseek", "to": "openai", "model": "gpt-4o" }]
}
```

`limits` 对内置 provider 是全局的：三个 provider 共享一份配额，所以 `concurrency: 1` 会串行化跨 provider 的调用。`fallback[].provider` 是主 provider，`to` 是备用 provider；`to` 必须已挂载且与 `provider` 不同，否则整条忽略并留一条 `llm.json:` warning。两个键都可选，不写就不包装。`providers` 子命令把已应用与已忽略的条目作为 `Harness.llmWarnings` 行打印，例如 `llm.json: limits applied (concurrency=2, requestsPerMinute=60)` 与 `llm.json: fallback[0] applied: "deepseek" → "openai"`。

## Understand the implementation

**限流。** `limitProvider(factory, options)` 建一份限流器并返回 `(route) => limiter.wrap(factory(route))`。配额在 `stream()` 的第一次 `next()`（以及 `call()` 之前）取得，在流结束、抛错或中止的 `finally` 里归还，因此流内事件不受影响。队列严格 FIFO。`requestsPerMinute` 是开始时刻的 60 秒滑动窗口；窗口满时排队并每 25 毫秒重查，不直接拒绝；`now` 可注入，由测试时钟决定窗口何时释放。排队期间触发 `AbortSignal` 会立即把等待者移出队列。`concurrency`/`requestsPerMinute` 不是正整数时视为不限制；两档都不生效时不包装，原样返回 `factory`。

**fallback。** `fallbackProvider(primary, next, { on })` 依次尝试主 provider 与每个目标。首事件前失败包括：工厂抛错、流在首个 `next()` 前抛错、首事件是 `error` 终止事件，或（`on: 'error-and-abort'` 时）首事件是 `aborted` 终止事件。每次尝试用目标自己的工厂重建 provider，并把 `request.route` 换成 `{ provider, model }`，让适配器看到自己的身份。一旦已经产出事件，抛错原样抛、终止事件原样转发——流内切换会让调用方看到两条流拼接的 token。全部尝试失败时抛 `LlmError`，码是 `LLM_PROVIDER_FAILED`，消息里带尝试链（`primary/model-a → backup/model-b`），`failure` 保留最后一次失败的码。调用方的 signal 已中止时永不切换。provider 若带非流式 `call()`，同一套切换规则也套在它上面；没有 `call()` 的目标按一次失败处理。

**包装层次。** `@new-harness/bundle-core` 的顺序是「限流 → fallback → 重试 → provider」：一次逻辑调用占一个配额，重试在单次尝试内部进行，重试耗尽后才切下一个 provider。

## Further Exploration

- [`@new-harness/llm`](../../core/llm/README.md)——`LlmProvider`、`ProviderFactory`、`LlmError` 与失败码。
- [`@new-harness/llm-retry`](../retry/README.md)——位于 fallback 内侧的首事件重试中间件。
- [`@new-harness/bundle-core`](../../bundle/core/README.md)——`<home>/llm.json` 解析与 provider 装配。
- [`@new-harness/llm-openai`](../openai/README.md)——没有 key 时在首事件前失败的 provider。

## Model Experience

### What the model sees

看不到。限流与 fallback 发生在 loop 与适配器之间；除了 fallback 命中时替换 `route`，请求正文不变。

### Token effect

首事件前失败的尝试通常几乎不计费，成功的那次正常计费；单次尝试内部的重试即使失败也可能计费。

### KV Cache effect

无。后续尝试重发同样的消息，是否复用 provider 自己的缓存由它决定。

## Known Limitations and Deferred Work

- **只有一层 fallback。** 目标按声明顺序尝试，不会递归使用目标自己的 fallback 链。
- **切换不区分错误类型。** 任何首事件前失败都会切换，包括别的 provider 也修不好的鉴权错误；`on` 只决定 provider 侧的 `aborted` 算不算失败。
- **没有 jitter、退避或熔断。** 等待是固定 FIFO 队列；重试策略归 `@new-harness/llm-retry`。
- **窗口重查有粒度。** `requestsPerMinute` 满窗时每 25 毫秒重查一次，放行最多晚 25 毫秒。
- **fallback 目标用启动时的配置快照。** 目标 provider 由解析后的 `llm.json` 配置构建；主 provider 用注册表当前配置。
- **`call()` 不属于 `LlmProvider`。** 它在运行时探测；包装器只在内层 provider 有时才暴露它。

## Dev Note

韧性属于 provider 中间件，和重试放在一起：loop 保持一条干净的错误路径，同时开几个调用、失败切给谁，都是宿主按配置做的决定，不是适配器的。
