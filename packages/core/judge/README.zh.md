---
description: "判定一条消息该由哪个 Agent 模式接：一次强制工具调用的参数就是结论，四种失败码，没有补救路径。"
kind: "package-reference"
---

# @new-harness/judge

[English](README.md) | 中文

## 概述

`@new-harness/judge` 只回答一个问题：给一条用户消息和现存的工作方式清单，这条消息该由哪种方式接，为什么。它不持有状态、不写记录、不改会话。判定者就是一个 `decide(input, signal?)` 调用：`ModeJudge` 拿到消息、最近几句，以及完整的方式清单——每种方式是它自己的 `id` 加它自己写的说明——发出恰好一次模型请求，返回 `JudgeVerdict`，里面是选中的方式 id、一句人话理由、答复按哪种编码回来、这次调用真正落到的 provider / 模型、花了多久，以及 provider 报告的 token 用量。编码是强制工具调用：模型只能靠调用 `decide_mode` 作答，而 `mode` 这个属性的取值被收窄成清单里的 id，所以清单外的选择会被模板挡掉，而不是从自由文本里抠出来。这里没有 JSON 提取、没有重试、没有第二种格式。失败只有四种码——`unavailable`、`timeout`、`unknown-mode`、`bad-shape`——由 `JudgeError` 携带，消息本身已经是可以直接给人看的一句真原因。判定失败之后调用方怎么办，是调用方的事；本包从不自己挑一个方式来顶上。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制](#known-limitations)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

### 建一个判定者，问它一次

`sessionModelJudge()` 是内置判定者：用会话此刻指向的模型，每次判定现取，所以换模型，判定者跟着换。

```text
import { sessionModelJudge, JudgeError } from '@new-harness/judge'

const judge = sessionModelJudge({
  llm: harness.ctx.llm,
  route: () => ({ provider: selection.provider, model: selection.model }),
})

try {
  const verdict = await judge.decide({
    message,
    recent: ['上一条消息', '再上一条'],
    modes: modes.map((mode) => ({ id: mode.id, description: mode.description ?? '' })),
  })
  // verdict.mode 一定在 modes 里；verdict.encoding 恒为 'tool'
} catch (error) {
  if (error instanceof JudgeError) {
    // error.code: 'unavailable' | 'timeout' | 'unknown-mode' | 'bad-shape'
    // error.message 已经是可以说给人听的一句真原因
  }
}
```

清单由调用方给。判定者从不自己取模式，因此它看不到调用方没列出来的方式，也没法把自己的可选范围扩大。

### 调用方欠判定结果什么

判定结果只是建议。`decide()` 不改会话方式、不换 harness、不碰记录。调用方拿 `verdict.mode` 和此刻生效的方式比，自己决定要不要换。判定失败不是拒收消息的理由：`JudgeError.code` 告诉调用方出了什么事，它可以照当前方式继续干，并用一行字说清为什么。

## 理解实现

`sessionModelJudge()` 填三个字段——id 是 `session-model`、一个显示用名字、`canJudge: true`——并闭包持有 LLM 注册表、模型来源、超时（默认 8 秒）与输出预算（默认 512 tokens）。

一次 `decide()` 做五件事：

1. 清单为空直接报 `unknown-mode`。没有可选项的判定者不算判定者。
2. 组请求：系统提示词是一句任务、把清单渲染成 `- <id>：<description>`、一句“只能用这个工具回答”、一句要求理由说人话；用户消息是最近几句加新消息。`toolChoice` 指 `decide_mode`，请求里只有这一个工具。
3. 在 `AbortSignal.timeout(timeoutMs)` 与调用方信号合并出的信号下调用——8 秒或调用方取消，谁先到算谁。模型声明了推理档位时取最浅的一档，因为这是分类，不是深思。
4. 读 `toolCalls`，必须有一个名为 `decide_mode` 的调用。没有就是 `bad-shape`，消息里带结束原因与输出 token 数。参数不是 JSON 也是 `bad-shape`。`mode` 不在清单里是 `unknown-mode`。
5. 返回 `{ mode, reason, encoding: 'tool', ms }`。理由缺失或空白时换成一句固定的话，而不是空字符串。

提示词里没有一个示例答案。示例答案就是把“什么情况派给谁”那张表换个地方再写一遍——那张知识已经在方式清单里，用的是每种方式自己的话。

## 进一步探索

- [`src/index.ts`](src/index.ts)——整个包：方式候选、输入、结论、四个失败码、`ModeJudge` 形状，以及带提示词与工具声明的那一个内置判定者。
- [`../../llm/openai/src/index.ts`](../../llm/openai/src/index.ts)——把 `toolChoice` 译成 wire 字段的适配器。只带一个工具时它发 `tool_choice: 'required'`，因为具名写法被部分 OpenAI 兼容网关整份请求拒掉。
- [`../../bundle/base/src/index.ts`](../../bundle/base/src/index.ts)——会话模型选择在这里装配；判定者通过 `route` 读它，所以永远跟着会话走。
- [`../../../apps/hostd/src/hostd.ts`](../../../apps/hostd/src/hostd.ts)——目前唯一的调用方：用 `loadModes(home)` 组清单，用户固定过方式就不判，把结论变成 chat 请求里的一次换做法。

-----

<a id="model-experience"></a>
## 模型体验

判定者站在每条用户消息的路径上，也是这个产品里唯一请模型给出结构化答案的地方。

### 模型看到什么

一条系统消息：一句任务、原样的方式清单（`- <id>：<description>`）、一句“工具是唯一作答方式”、一句要求理由写成一句人话。一条用户消息：最近几句做成项目符号列表，然后是 `新消息：<message>`。一个工具 `decide_mode`，两个必填属性——`mode` 是收窄到方式 id 的字符串；`reason` 是字符串。没有示例答案、没有规则列表、没有“如果消息是 X 就选 Y”。

### Token 影响

很小而且有界：清单随方式数量增长，不随对话增长。输出预算默认 512，因为答案是两个短字段，而推理模型会花掉一部分想事情。结论带上判定自己的 `provider` / `model` 与 provider 报告的用量，调用方因此能记下「这次是谁判的」；本包不汇总、不定价。

### KV Cache 影响

自身没有。每次调用独立，不共享前缀状态。只要清单不变，系统提示词就逐字节稳定，这正是 provider 侧前缀缓存想要的；但本包既不依赖它，也不报告它。

<a id="known-limitations"></a>
## 已知限制

这些是当前契约本身的性质，不是待办。

- **只有一种编码。** 结论来自强制工具调用。不能被强制调用工具的模型当不了判定者；这里没有 JSON Schema 或纯 JSON 那条路，加上它等于给同一个答案配第二个解析器。
- **无视强制工具的模型算 `bad-shape`，不重试。** 消息里带结束原因与输出 token 数，通常够分清“预算全花在想事情”和“不肯按模板回话”。
- **判定者只看文本。** 消息与最近几句。没有文件、没有工作区、没有记录、没有附件。
- **最近几句由调用方整份提供。** 本包不取、不裁、不摘要。
- **一次调用一份清单。** 不按当前 harness 能挂什么做预过滤；调用方给什么就考虑什么。
- **结论不在这里落记录。** 本包只返回一个对象。事件写到哪儿、写什么，是调用方与被调用方之间的契约。
- **被测量的只有时间与用量。** `ms` 是模型调用前后的墙钟；`usage` 是 provider 报的输入/输出 token，本包不算价格、不累计。
- **超时覆盖整次调用。** 8 秒是模型请求本身，不含调用方内部排队。
- **取消不被翻译。** 调用方信号触发的 abort 表现为 provider 失败，不是 `timeout`；只有本包自己的超时产生 `timeout`。
- **`reason` 不校验内容。** 只校验它是非空字符串。它是不是一句有用的话，本包判断不了。
- **没有备用判定者。** 配的那个模型判不了就判不了；换谁来判是调用方的决定。`route` 是函数，调用方可以让它指向一个专门的模型（hostd 读 `llm.json` 的 `judge`），也能在两次调用之间改。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁；本包每个导出的类型、函数与字段都带 JSDoc，公开函数为每个参数和返回值写了 `@param`/`@returns`。
- `npm test`——本包没有自己的 spec 文件。它负责的行为由两个真正的调用方覆盖：chat 端点（一条结论、一次换做法，或一行失败）与 Studio 里的模型选择流程。要写 spec 就得脚本化一个 `Pick<LlmRegistry, 'call' | 'resolveModel'>`，真要出现回归时这很便宜，不必提前写。
- `package.json` 只导出 `.` → `src/index.ts`；`@new-harness/llm` 是唯一的 peer dependency，本包不 import 别的包。
- 本包刻意不是服务，也没有注册表。只有一个判定者时没有东西可注册；扩展点是 `ModeJudge` 这个接口，第二个判定者就放在今天放第一个的位置。
- 四个码的存在，是为了让调用方不必解析消息就能写出真原因：`unavailable`（模型或网络说不行）、`timeout`（过了 8 秒）、`unknown-mode`（清单外的 id）、`bad-shape`（没有工具调用，或参数不是 JSON）。
- `canJudge` 带着，但现在没人读：内置判定者恒为 true，也没有一份判定者清单可以用来过滤。它留着是因为它是“一个判定者是什么”的一部分，不是因为已经有面板。
- 单工具发 `tool_choice: 'required'` 这个决定在 OpenAI 兼容适配器里，不在本包：判定者要求的是“就调这个，只有这个”，适配器负责为这个语义挑覆盖面最广的 wire 写法。

这里的交换是拿深度换广度：一次强制工具调用、四个失败码、一个三字段加耗时的结论，换掉一层得替每家模型猜“它那句话是什么意思”的格式化。

</details>
