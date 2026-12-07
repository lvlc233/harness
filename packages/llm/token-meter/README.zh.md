---
description: "对一次请求或回放的会话日志做本地启发式 token 估算与上下文压力：文本/文件/工具/图片分项，图片只记张数不猜 token，压力对着调用方给出或日志记录下来的上下文窗口算。"
kind: "package-reference"
---

# @new-harness/llm-token-meter

[English](README.md) | 中文

## Summary

`@new-harness/llm-token-meter` 估算一次请求已经带了多少输入 token、离上下文窗口还有多远；没有分词器，不访问网络，也不内置任何厂商的 token 数字。`estimateTextTokens(text)` 是底层的字符启发式；`estimateContentTokens(content)` 把消息正文分成文本、确定性文件占位与图片张数；`estimateToolSchemaTokens(tools)` 给序列化后的工具声明算 token；`estimateRequestTokens(request, options?)` 把这三项加起来，并在调用方没有给出全部图片的估算总量 `imageTokens` 时把图片记成 `unknownImages`。`contextPressure(estimate, contextWindow?)` 把估算变成比值与剩余额度——没有可信窗口时这两项直接省略，不编分母。`measureContext(events)` 回放一段 record 日志：读写入方放在 `request/header` 上的可选估计字段，返回每一步的压力以及最后一步与峰值步。所有数字都是写明的本地启发式；估不出来的部分一律标 unknown，不写成 0。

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
import {
  contextPressure,
  estimateContentTokens,
  estimateMessagesTokens,
  estimateRequestTokens,
  estimateTextTokens,
  estimateToolSchemaTokens,
  measureContext,
} from '@new-harness/llm-token-meter'

estimateTextTokens('abcd')            // 1
estimateTextTokens('abcde')           // 2
estimateTextTokens('中文')             // 2

estimateContentTokens('abcd')
// { tokens: 1, images: 0, files: 0, unknownImages: 0 }
estimateContentTokens([
  { type: 'text', text: 'abcd' },
  { type: 'file', attachment: fileRef },     // 按 `[file <name|id>]` 占位文本计
  { type: 'image', attachment: imageRef },   // 只记张数，不计 token
])
// { tokens: 1 + 4, images: 1, files: 1, unknownImages: 1 }

estimateToolSchemaTokens(request.tools)      // 没有工具时是 0
estimateMessagesTokens(request.messages)
// 只算历史消息：正文 + assistant 的 toolCalls 名称与参数；没有工具声明
estimateRequestTokens(request)
// { text, files, tools, images: 0, total, unknownImages: <图片张数> }
estimateRequestTokens(request, { imageTokens: 85 })
// { text, files, tools, images: 85, total, unknownImages: 0 }
// 85 是本次请求全部图片的估算总量，不是每张图的数

const pressure = contextPressure(estimateRequestTokens(request), 128_000)
// { estimate: { total, breakdown }, contextWindow: 128000,
//   ratio: total / 128000, remaining: 128000 - total, partial: false }
contextPressure(estimateRequestTokens(request))
// { estimate: { total, breakdown }, partial }  —— 没有 ratio，也没有 remaining
```

换成回放会话日志：

```text
const session = measureContext(record.events())
// { steps: [{ step, pressure }, ...], latest, peak }
session.steps[0]?.step                       // request/header 上记录的步序号
session.latest?.estimate.total               // 最后一个可读步
session.peak?.estimate.total                 // 总量最大的一步，并列取靠前
```

`estimate.breakdown` 是已知时的四类分项 `TokenEstimate`；日志只记了总量时给 `{ total }`，`breakdown` 缺席。

## Understand the implementation

`estimateTextTokens(text)` 按 Unicode 码位走一遍字符串并分成两类：码位 < 128 的是 ASCII，每 `TEXT_CHARS_PER_TOKEN`（4）个字符算 1 token、向上取整；其余每个码位算 1 token。两部分相加，空串是 0。取整只在每次调用末尾做一次，所以 `abcd` 是 1、`abcde` 是 2。常量本身导出，调用方可以引用规则而不是记数字。

`estimateContentTokens(content)` 接受公共正文与解析后正文。字符串整体算文本。块数组里，`text` 块加文本 token，`file` 块加 `filePlaceholderText(block)` 的 token——就是适配器实际发出的 `[file <name|id>]` 文本——`image` 块不加 token，只抬图片张数。`tokens` 是文本加文件占位；`files` 是文件块张数；`images` 与 `unknownImages` 都是图片块张数，因为内容级估算没有图片口径。这里不展开嵌套：文件占位就按它变成的文本计价。

`estimateToolSchemaTokens(tools)` 把每份声明序列化成 `JSON.stringify({ name, description, parameters })`——就这个字段顺序、就这三个字段——再走 `estimateTextTokens` 求和。`undefined` 与 `[]` 都是 0，"没有工具"不需要特判。

`estimateMessagesTokens(messages)` 逐条消息累加正文的文本与文件占位 token；assistant 消息的 `toolCalls` 再把每个调用的 `name` 与 `arguments` 文本加进 `text`——`callId` 不计价，它在 wire 上不进内容。图片只抬 `unknownImages`，`tools` 与 `images` 恒为 0：历史里没有工具声明，也没有图片口径。

`estimateRequestTokens(request, options)` 用 `estimateMessagesTokens()` 算 `request.messages`，再加上工具总量，所以同一份消息在两条路径上的 `text` 是同一个数。`TokenEstimate` 里四个命名字段都是 token 数——`files` 是文件占位的 token 成本，和 `ContentEstimate.files` 的块张数不是一回事——只有 `unknownImages` 数的是图片张数。图片跨所有消息计数，但张数只是统计：`options.imageTokens` 是有限非负数时，`images` 就是这个总量、不再乘张数，`unknownImages` 是 0；否则 `images` 是 0，`unknownImages` 是张数，`total = text + files + tools + images` 因此不含它们。这个选项是本次请求全部图片估算之和，不是每张图的费率。负数、`NaN` 或无穷大的 `imageTokens` 视为没给。

`contextPressure(estimate, contextWindow?)` 把估算包成 `{ total, breakdown: estimate }`；`contextWindow` 是大于 0 的有限数时再补上 `contextWindow`、`ratio = total / contextWindow` 与 `remaining = contextWindow - total`。请求超过窗口后 `remaining` 是负数，不夹到 0。没有可信窗口时这三个字段直接缺席，调用方看到的是 `{ estimate, partial }`，没有凭空造的分母。`partial` 是 `estimate.unknownImages > 0`：总量因为没计价的图片而偏低。

`measureContext(events)` 按顺序扫事件，只看 `request/header`。从每条 header 上读三个可选字段——`estimate`（六个数完整分项）、`estimatedInputTokens`（只有总量）、`contextWindow`——每个数字都校验成有限且 `>= 0`。`step` 也必须是有限非负数。分项校验通过时优先用分项，否则用合法的 `estimatedInputTokens` 当 `{ total }`，不按 0 补齐分项。字段校验失败只丢那个字段、不丢整条 header：总量合法的 header 即使分项或窗口不可用也照常产生一步；连总量都拼不出来的 header 不产生这一步。任何情况下都不抛错。`steps` 按事件顺序排列，`latest` 是最后产生的一步，`peak` 是 `estimate.total` 最大的一步（并列取靠前）。没有可读 header 时结果是 `{ steps: [] }`，`latest` 与 `peak` 都不出现。

record 的事件表只声明了 `request/header` 的路由字段；这些估计字段按可选数据做结构读取，所以没有它们的日志就是不产生任何步，而不是坏日志。

## Further Exploration

- [`@new-harness/llm`](../../core/llm/README.md)——`ResolvedChatRequest`、`LlmContent`、`ToolSchema`，以及本包给文件块计价用的 `filePlaceholderText()`。
- [`@new-harness/record`](../../core/record/README.md)——`measureContext()` 回放的事件日志；它的 `request/header` 带步序号与这些可选估计字段。
- [`@new-harness/attachment`](../../attachment/attachment/README.md)——`estimateImageTokensFor()` 用附件引用的像素尺寸算出单张估算，调用方把它们求和成 `imageTokens` 选项要的总量。
- [`@new-harness/loop`](../../agent/loop/README.md)——每步写一条 `request/header` 的循环，也是本包度量的请求的发出方。

## Model Experience

### What the model sees

看不到。这个包只是对文本、内容块与日志做算术，既不构造也不修改请求。

### Token effect

不改变发出去的东西。估算存在于请求旁边而不是请求里面；调用方觉得偏高就得自己处理。

### KV Cache effect

没有。本包只数输入 token，不知道其中哪些是 provider 从缓存里读的。

## Known Limitations

- **没有分词器。** ASCII 按 4 字符 1 token，非 ASCII 每个码位 1 token。中文正文、代码与 JSON 的 token 密度可能高到让这套算法严重偏低；这些数字用于本地预算，不用于计费。
- **图片永远不猜。** 图片 token 取决于 provider 与像素；调用方没给 `imageTokens` 时，图片只计入 `unknownImages` 并从 `total` 里排除。附件引用的 `width`/`height` 在这里不读。
- **`imageTokens` 按整请求总量直接采信。** 本包分不清这个数覆盖了请求里的全部图片还是每张图的费率；把每张的数当总量传会静默少算。
- **工具调用按文本计价。** `toolCalls` 只算 `name` 与 `arguments` 的文本；`callId`、wire 上的 `type` 字段与 JSON 结构开销都不计。
- **工具声明只按三个字段计价。** `name`、`description`、`parameters` 按这个顺序序列化；schema 上的其它东西忽略，JSON 分隔符本身也算进字符数。
- **不查上下文窗口。** 窗口就是调用方传的或日志记的那个；包里没有模型目录，没有窗口就没有比值与剩余额度。
- **只有总量时没有分项。** 对只记了 `estimatedInputTokens` 的 header，`measureContext()` 给 `{ total }`，不把总量摊到文本/文件/工具/图片上。
- **坏数字按字段丢弃。** 负数、非有限数或非数字的字段忽略；只要还有别的字段给出总量，这条 header 仍产生一步。本包只报日志支撑得起的东西，遇到脏事件不抛错。
- **分项是全有或全无。** 日志里的 `estimate` 只要六个数里有一个校验不过，整块分项就忽略；总量在 `estimatedInputTokens` 合法时回落到它。
- **窗口必须是正数。** `0`、负数、`NaN` 与无穷大窗口都当"没有窗口"，不当成满窗口或空窗口。
- **不缓存。** 每个函数都从输入重新算，调用之间没有增量状态。

## Dev Note

token 与压力估算是对已有数据的算术，所以它是普通库包：不注册 `ctx`，没有文件或网络 I/O，也不认识任何 provider。测试钉住字符启发式、内容块分类、工具序列化、请求累加、压力数学与回放校验规则；UI 与 CLI 接这些函数，而不是各写一套。
