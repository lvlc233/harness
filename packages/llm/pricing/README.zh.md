---
description: "按已记录的 usage 计算 token 成本：读 `<home>/pricing.json`，给一次用量定价，按模型聚合，并把没有价格的模型计数而不是猜一个数。"
kind: "package-reference"
---

# @new-harness/llm-pricing

[English](README.md) | 中文

## Summary

`@new-harness/llm-pricing` 把已记录的 token 用量换成金额，但包内不含任何供应商价格，也不访问网络。`loadPricing(home)` 读 `<home>/pricing.json`；`costOf(usage, price)` 把一次用量拆成输入/输出/缓存读/缓存写四项成本，总额保留 6 位小数；`summarizeCost(samples, pricing)` 按模型聚合这些样本，并统计价格表里查不到的模型次数。`samplesFromEvents(events)` 走一遍 record 已提交的事件，把每条带 `usage` 的 `assistant/message` 或 `assistant/attempt` 归到最近一次 `request/header` 的模型上，于是“会话日志 → 账单”只要两次调用。价格表缺失或损坏就是空表：所有模型都算未知，`costOf` 返回 `undefined`，汇总只报 `unknownCalls`，不编造金额。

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
import { costOf, loadPricing, samplesFromEvents, summarizeCost } from '@new-harness/llm-pricing'

const pricing = loadPricing(home)                       // <home>/pricing.json
const summary = summarizeCost(samplesFromEvents(record.events()), pricing)

summary.currency                                        // 文件没声明时是 'USD'
summary.total                                           // 有价格的模型成本之和
for (const model of summary.models) {
  model.model                                           // 模型 id
  model.input + model.output + model.cacheRead + model.cacheWrite === model.total
}
summary.unknownModels                                   // [{ model, calls }, ...]
summary.unknownCalls                                    // 查不到价格的调用次数
```

单看一次用量：

```text
const price = pricing.models['some-model']              // ModelPrice | undefined
const cost = costOf({ inputTokens: 1200, outputTokens: 300 }, price)
// 模型不在表里时是 undefined
// 否则 { input, output, cacheRead, cacheWrite, total }
```

它读的是普通 JSON。价格单位是每百万 token，下面这些数字只是占位，不是供应商报价：

```json
{
  "currency": "USD",
  "models": {
    "some-model": {
      "inputPerMTok": 0.5,
      "outputPerMTok": 2,
      "cacheReadPerMTok": 0.05,
      "cacheWritePerMTok": 0.6
    }
  }
}
```

`currency` 与两个缓存价可选；`inputPerMTok` 与 `outputPerMTok` 必填。

## Understand the implementation

`loadPricing(home)` 用 `node:fs` 读 `<home>/pricing.json`，每次调用都重新读。读失败（文件缺失、权限）、JSON 解析失败、顶层不是普通对象，统统收敛成 `{ currency: 'USD', models: {} }`。顶层 `currency` 是非空字符串时原样保留，否则默认 `USD`。`models` 下每个条目单独校验：`inputPerMTok` 与 `outputPerMTok` 必须是有限且 `>= 0` 的数字；`cacheReadPerMTok` 与 `cacheWritePerMTok` 可以缺省，但一旦出现就必须过同一道校验。必填价或可选缓存价有一条非法，只丢这个条目，其余照常保留；未知的多余键忽略。结果是冻结对象。

`costOf(usage, price)` 是纯算术。token 数先收敛成非负有限数。缓存字段按 **`inputTokens` 的子集**解释（Known Limitations 里会再写一遍这个假设）：缓存读/缓存写的 token 从 `inputTokens` 里扣出来——`inputTokens - cacheReadTokens - cacheWriteTokens` 按 `inputPerMTok` 计价，缓存部分按各自的缓存价，缓存价缺失时回退到输入价。缓存数超过输入总量时按先读后写的顺序夹进输入总量。输出直接按 `outputPerMTok` 计价。四项各自四舍五入到 6 位小数，`total` 是这四个已取整分项之和再取整，所以打印出来的分项加起来一定等于打印出来的总额。没有价格就没有数字：`costOf` 返回 `undefined`，从不补一个默认值。

`samplesFromEvents(events)` 按 `seq` 顺序走事件，记住每条 `request/header` 的模型 id；此后每条带 `usage` 的 `assistant/message` 或 `assistant/attempt` 变成一条 `{ model, usage }` 样本：失败/取消的流也可能已经消耗 token，按普通调用计价。前面没有 header 的用量无从归属，直接跳过。没有 `usage` 的 attempt 不产生样本（不按 0 token 计一次调用），因此也不会进 `unknownCalls`。被 `surface: 'replace'` 隐藏的区间照样计入：那些 token 已经花掉。

`summarizeCost(samples, pricing)` 按模型 id 分组，累加 token 数（与 `costOf` 用同一套夹取规则）和四项单次成本，然后按 id 排序模型与未知模型，保证输出稳定。有价格的模型进 `models`；没价格的进 `unknownModels` 并带调用次数，`total` 只含有价格的模型。`currency` 原样来自价格表；这里不做任何币种换算。

## Further Exploration

- [`@new-harness/record`](../../core/record/README.md)——事件日志，提供 `assistant/message.usage`、`assistant/attempt.usage` 与 `request/header.model`。
- [`@new-harness/loop`](../../agent/loop/README.md)——写入这些事件、每条模型流一条 `assistant/message` 或 `assistant/attempt` 的循环。
- [`@new-harness/home-paths`](../../util/home-paths/README.md)——解析传给 `loadPricing()` 的 `<home>`。
- [`@new-harness/llm`](../../core/llm/README.md)——`LlmUsage`，usage 进入 record 之前的形状。

## Model Experience

### What the model sees

看不到。这个包只是在事后对日志做算术，既不构造请求也不写事件。

### Token effect

无。它只给别处已经花掉的 token 定价。

### KV Cache effect

不影响请求。缓存字段只改变已记录输入 token 的计费方式。

## Known Limitations and Deferred Work

- **缓存字段是 `inputTokens` 的子集。** 仓库里目前没有任何地方写缓存 token 字段——record 的 `TokenUsage` 与 provider 的 `LlmUsage` 都只有 `inputTokens`/`outputTokens`——所以对现有日志来说缓存分支是休眠的。以后开始上报 provider 缓存明细的适配器必须把缓存 token 作为 `inputTokens` 的子集上报；Anthropic 协议里 `input_tokens` 不含缓存读写，适配器要先把被排除的部分加进 `inputTokens` 再上报。
- **币种只是标签。** 所有金额都在价格表声明的 `currency` 里，没有汇率换算，也没有多币种表。
- **包内不带任何价格。** 文件缺失或为空时所有模型都是未知：成本以 `undefined`/`unknownCalls` 呈现，从不估算。
- **只用模型 id 作键。** 两个 provider 服务同一个模型 id 时共用一条价格，没有按 provider 覆盖的入口。
- **分项各留 6 位小数。** 总额是已取整分项之和，因此与“先加总再取整”可能相差每个分项最多 10⁻⁶。
- **没有 header 的用量被丢掉。** 如果一条 `assistant/message` 或 `assistant/attempt` 带 usage 但前面没有 `request/header`，`samplesFromEvents()` 无法归属，会跳过它。
- **不缓存、不监听。** `loadPricing()` 每次调用都重新读文件，何时重载由调用方决定。
- **坏的缓存价丢掉整个条目。** 不保留基础价、悄悄忽略坏掉的缓存价。

## Dev Note

成本是对已有数据的算术，所以它是库包而不是 service 或 provider：不注册 `ctx`，除了读一个 JSON 文件没有别的 I/O，测试钉住解析规则、6 位小数的数学、按模型聚合与未知模型计数。CLI 的 `usage` 命令由调用方接在这三个函数上。
