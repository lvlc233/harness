/**
 * 摘要：指令与请求形状、摘要路由的发送窗口、输入预算与缩小判据。
 *
 * 摘要请求只带跨度内可见消息与一条固定指令；不带 system，也不授权模型调用
 * 工具。跨度里的图片块在交给适配器之前换成确定性文本占位 `[image <id>]`，
 * 未解析的图片引用不会进入请求。
 *
 * @module @new-harness/compaction/summary
 */

import { imagePlaceholderText } from '@new-harness/llm'
import type { LlmMessage, ModelRoute, ToolSchema } from '@new-harness/llm'
import { estimateMessagesTokens, estimateTextTokens } from '@new-harness/llm-token-meter'
import { safeBoundaries } from './selection.ts'
import type { MessageEntry, ResolvedCompactionPolicy, ResolvedSummaryConfig } from './types.ts'
import { CompactionError } from './types.ts'

/** 发给摘要模型的最后一条 user 消息（契约文本，逐字使用）。 */
export const SUMMARY_INSTRUCTION = [
  '你是一个 coding agent 会话的上下文检查点生成器。上面是这次会话早前的一段历史，可能已经包含一条更早的检查点。',
  '',
  '把它压缩成一份记录：让另一个模型在没有任何其他上下文的情况下，读完就能接着做。',
  '',
  '只输出 Markdown，严格按下面八节，按顺序，八节都必须出现。某节没有内容时写 `- （无）`。用短条目，不要写散文段落。',
  '',
  '## 目标与约束',
  '- 用户最初的要求，以及之后变化过的要求；原话里关键的约束逐字保留',
  '',
  '## 已确认的决策',
  '- 决定 + 理由（一行一条）；被明确否决的做法也写出来',
  '',
  '## 代码与文件',
  '- 精确路径：它现在是什么状态、关键改动是什么',
  '- 运行过并确认有效的命令',
  '',
  '## 错误与修复',
  '- 报错原文的关键片段、原因、修法',
  '- 用户纠正过的地方逐条列出',
  '',
  '## 仍然有效的工具事实',
  '- 从工具输出里得到、后面还要用的事实：版本、路径、行号、数值、接口形状',
  '',
  '## 未完成的工作',
  '- 已被明确要求但还没做完的事',
  '',
  '## 当前位置',
  '- 检查点之前的最后状态：正在做什么，做到哪一步',
  '',
  '## 下一步',
  '- 唯一的下一个动作；没有时写 `- （无）`',
  '',
  '规则：',
  '- 保留精确的文件路径、命令、错误串、标识符、数值与函数签名；英文技术名不要翻译。',
  '- 不要评价这段历史，不要写「会话被压缩过」「以上是摘要」这类话。',
  '- 历史里可能包含当前正在处理的用户请求。若最后一条 user 消息提出的要求还没有完成，把它写进「未完成的工作」与「下一步」，并在「目标与约束」里逐字保留它的关键约束。',
  '- 上面的历史里如果已经有 <checkpoint> 块，那是更早的检查点：仍然成立的事实留下，过时的丢掉，与之后的信息合并成一份，不要原样搬运。',
  '- 只输出检查点正文：不要调用任何工具，不要输出任何额外说明。',
].join('\n')

/** 摘要指令的估算 token 价；发送预算与测试共用。 */
export const SUMMARY_INSTRUCTION_TOKENS = estimateTextTokens(SUMMARY_INSTRUCTION)

/** `buildSummaryRequest()` 的输入。 */
export interface SummaryRequestInput {
  /** 跨度内已渲染的可见消息。 */
  readonly span: readonly LlmMessage[]
  /** 跨度里存在 toolCalls 时取的当步工具声明。 */
  readonly tools?: readonly ToolSchema[]
  /** 摘要输出上限。 */
  readonly maxTokens: number
}

/** 一次摘要请求的负载。 */
export interface SummaryRequest {
  /** 历史消息加最后的指令。 */
  readonly messages: readonly LlmMessage[]
  /** 工具声明；跨度里没有 toolCalls 时省略。 */
  readonly tools?: readonly ToolSchema[]
  /** 输出上限。 */
  readonly maxTokens: number
}

/**
 * 把一条消息里的图片块换成确定性文本占位。
 *
 * 纯文本消息与不含图片的消息原样返回（引用不变）；有图片时返回新的消息，
 * 正文仍是块数组，但不再有 image 块。附件引用本身不解析、不读字节。
 * @param message - 已渲染的 llm 消息。
 * @returns 不含 image 块的消息。
 */
export function collapseImageBlocks(message: LlmMessage): LlmMessage {
  if (typeof message.content === 'string') return message
  if (!message.content.some((block) => block.type === 'image')) return message
  return {
    ...message,
    content: message.content.map((block) => (
      block.type === 'image'
        ? { type: 'text' as const, text: imagePlaceholderText(block) }
        : block
    )),
  }
}

/**
 * 估一条可见消息在摘要请求里的价格。
 *
 * 图片按占位文本计价；这样多图跨度不会因为「图片 token 不计入历史价」而被
 * 低估发送预算。
 * @param message - 已渲染的 llm 消息。
 * @returns 占位替换后的估算 token 数。
 */
export function summaryMessagePrice(message: LlmMessage): number {
  return estimateMessagesTokens([collapseImageBlocks(message)]).total
}

/**
 * 构造摘要请求。
 * @param input - 跨度消息、工具声明与输出上限。
 * @returns 可直接交给 `ctx.llm.call()` 的 messages/tools/maxTokens。
 */
export function buildSummaryRequest(input: SummaryRequestInput): SummaryRequest {
  const messages: LlmMessage[] = input.span.map(collapseImageBlocks)
  messages.push({ role: 'user', content: SUMMARY_INSTRUCTION })
  return Object.freeze({
    messages: Object.freeze(messages),
    ...(input.tools === undefined ? {} : { tools: input.tools }),
    maxTokens: input.maxTokens,
  })
}

/** `resolveSummaryWindow()` 的输入。 */
export interface SummaryWindowInput {
  /** 摘要路由适配器声明的窗口。 */
  readonly preparedWindow?: number
  /** `summary.contextWindow` 配置。 */
  readonly configuredWindow?: number
  /** 摘要路由是否就是当步路由。 */
  readonly sameRoute: boolean
  /** 主路发生效窗口；只有同路由时才可借用。 */
  readonly policyContextWindow?: number
  /** 主路生策略预算；跨路由且都缺窗口时它是策略输入预算。 */
  readonly historyBudgetTokens?: number
}

/**
 * 解析摘要路由的发送窗口。
 *
 * 顺序：摘要适配器声明 → `summary.contextWindow` → 同路由时的主路生窗口 →
 * `historyBudgetTokens`（策略输入预算，不是窗口）。跨路由不得借用主路生窗口。
 * @param input - 四个候选来源与同路由标记。
 * @returns 发送窗口；全部缺失时为 undefined。
 */
export function resolveSummaryWindow(input: SummaryWindowInput): number | undefined {
  return input.preparedWindow
    ?? input.configuredWindow
    ?? (input.sameRoute ? input.policyContextWindow : undefined)
    ?? input.historyBudgetTokens
}

/**
 * 计算摘要请求的发送预算。
 *
 * 预算 = 窗口 − 摘要输出上限 − 指令价 − 工具声明价（无工具为 0）。窗口连
 * 「输出 + 指令」都装不下是配置错误；只被工具或跨度吃掉则留给运行期缩跨度。
 * @param window - 摘要路由发送窗口。
 * @param maxTokens - 摘要输出上限。
 * @param toolsPrice - 工具声明价；没有工具时为 0。
 * @returns 可用的输入预算；可能 ≤ 0（由运行期按缩跨度处理）。
 * @throws CompactionError 窗口小于 `maxTokens + 指令价` 时为 `CONFIG_INVALID`。
 */
export function summarySendBudget(window: number, maxTokens: number, toolsPrice: number): number {
  const fixed = maxTokens + SUMMARY_INSTRUCTION_TOKENS
  if (window < fixed) {
    throw new CompactionError(
      'CONFIG_INVALID',
      `summary window ${window} is smaller than summary.maxTokens ${maxTokens} plus instruction `
        + `${SUMMARY_INSTRUCTION_TOKENS}`,
    )
  }
  return window - fixed - toolsPrice
}

/** `findSpanEnd()` 的输入。 */
export interface SpanEndInput {
  /** 带位置的全部可见消息。 */
  readonly entries: readonly MessageEntry[]
  /** 与 `entries` 对齐的摘要价（图片按占位计价）。 */
  readonly prices: readonly number[]
  /** 选区给出的终点下标。 */
  readonly chosenEnd: number
  /** 发送预算。 */
  readonly budget: number
  /** 吸收下界：上一条检查点事件的 seq；没有检查点时为 -1。 */
  readonly lowerBoundSeq: number
}

/**
 * 在发送预算内找最大的安全跨度终点。
 *
 * 从 `chosenEnd` 往前退，只考虑安全边界，且不得越过吸收下界。前缀价
 * `sum(prices[0..i])` 必须装进预算。
 * @param input - 可见消息、摘要价、选区终点、预算与下界。
 * @returns 终点下标；装不下时为 undefined。
 */
export function findSpanEnd(input: SpanEndInput): number | undefined {
  const { entries, prices, chosenEnd, budget, lowerBoundSeq } = input
  const prefix: number[] = []
  let sum = 0
  for (const price of prices) {
    sum += price
    prefix.push(sum)
  }
  const safe = new Set(safeBoundaries(entries))
  for (let index = Math.min(chosenEnd, entries.length - 1); index >= 0; index -= 1) {
    if (!safe.has(index)) continue
    if (entries[index]!.seq < lowerBoundSeq) break
    if ((prefix[index] ?? 0) <= budget) return index
  }
  return undefined
}

/** `checkSummaryShrink()` 的输入。 */
export interface SummaryShrinkInput {
  /** 写进历史的检查点消息正文（框定 + 摘要）。 */
  readonly checkpointContent: string
  /** 跨度内可见消息的文本价（已应用本次修剪）。 */
  readonly spanPrice: number
}

/** 缩小判据的结果。 */
export interface SummaryShrinkResult {
  /** 检查点消息的文本价。 */
  readonly afterPrice: number
  /** 跨度可见消息的文本价。 */
  readonly beforePrice: number
  /** 检查点是否严格更小。 */
  readonly smaller: boolean
}

/**
 * 比较检查点消息与跨度价。
 * @param input - 检查点正文与跨度价。
 * @returns 前后价格与是否严格更小。
 */
export function checkSummaryShrink(input: SummaryShrinkInput): SummaryShrinkResult {
  const afterPrice = estimateMessagesTokens([{ role: 'user', content: input.checkpointContent }]).total
  return Object.freeze({
    afterPrice,
    beforePrice: input.spanPrice,
    smaller: afterPrice < input.spanPrice,
  })
}

/**
 * 摘要路由：配置了 provider/model 就用它，否则用当步路由。
 * @param policy - 生效策略。
 * @param route - 当步路由。
 * @returns 实际要调用的路由。
 */
export function summaryRouteOf(policy: ResolvedCompactionPolicy, route: ModelRoute): ModelRoute {
  const summary: ResolvedSummaryConfig = policy.summary
  if (summary.provider === undefined || summary.model === undefined) return route
  return { provider: summary.provider, model: summary.model }
}
