/**
 * 确定性历史压缩：不调模型，只按预算裁剪。
 *
 * 顺序：
 * 1. 未超预算原样返回；
 * 2. 保留最近 N 条，旧的 tool 结果替换成占位；
 * 3. 仍超预算时，截断旧消息正文（保留头尾）；
 * 4. 仍超预算时，从最旧的前缀整段丢弃，插入一条省略标记。
 *
 * tool 消息必须保留 `toolCallId`，否则 provider 会认为调用没有结果；
 * 丢弃前缀时不会把一条孤立的 tool 消息留在开头。
 *
 * @module @new-harness/compaction-basic
 */

import type { LlmContent, LlmMessage } from '@new-harness/llm'

/** 压缩选项。 */
export interface CompactionOptions {
  /** 历史总字符预算；默认 24_000。 */
  readonly maxChars?: number
  /** 最近多少条不裁剪；默认 8。 */
  readonly keepRecentMessages?: number
  /** 旧消息正文截断到多少字符；默认 200。 */
  readonly truncateTo?: number
}

/** 默认预算：24k 字符。 */
const DEFAULT_MAX_CHARS = 24_000

/** 默认保留最近 8 条。 */
const DEFAULT_KEEP_RECENT = 8

/** 默认截断到 200 字符。 */
const DEFAULT_TRUNCATE_TO = 200

/**
 * 估算一段正文占用的字符数。
 *
 * 块数组只累加文本块的字数：图片字节不由字符预算衡量，也不截断。
 * @param content - 消息正文。
 * @returns 字符数。
 */
function contentSize(content: LlmContent): number {
  if (typeof content === 'string') return content.length
  let size = 0
  for (const block of content) {
    if (block.type === 'text') size += block.text.length
  }
  return size
}

/**
 * 估算一条消息占用的字符数。
 * @param message - 消息。
 * @returns 正文字符数加工具调用参数长度。
 */
function sizeOf(message: LlmMessage): number {
  let size = contentSize(message.content)
  if (message.role === 'assistant' && message.toolCalls !== undefined) {
    for (const call of message.toolCalls) size += call.name.length + call.arguments.length
  }
  return size
}

/**
 * 截断一段正文，保留头尾。
 * @param text - 原文。
 * @param max - 最大字符数。
 * @returns 截断后的文本。
 */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  const head = Math.max(1, Math.floor(max * 0.6))
  const tail = Math.max(1, max - head)
  return `${text.slice(0, head)}…[${text.length - max} chars omitted]…${text.slice(-tail)}`
}

/**
 * 替换一条工具的旧结果。
 * @param message - tool 消息。
 * @returns 内容被替换后的消息。
 */
function pruneTool(message: LlmMessage): LlmMessage {
  return {
    ...message,
    content: `[tool result pruned: ${contentSize(message.content)} chars]`,
  }
}

/**
 * 压缩一段模型历史。
 * @param messages - 按时间顺序的历史。
 * @param options - 预算与保留策略。
 * @returns 新数组；未压缩时返回原数组。
 */
export function compactMessages(
  messages: readonly LlmMessage[],
  options: CompactionOptions = {},
): readonly LlmMessage[] {
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS
  const keepRecent = options.keepRecentMessages ?? DEFAULT_KEEP_RECENT
  const truncateTo = options.truncateTo ?? DEFAULT_TRUNCATE_TO
  let total = messages.reduce((sum, message) => sum + sizeOf(message), 0)
  if (total <= maxChars) return messages

  const result: LlmMessage[] = messages.map((message) => message)
  const cutoff = Math.max(0, result.length - keepRecent)

  // 1. 旧的 tool 结果先压成占位。
  for (let index = 0; index < cutoff && total > maxChars; index += 1) {
    const message = result[index]!
    if (message.role !== 'tool') continue
    const next = pruneTool(message)
    const saved = sizeOf(message) - sizeOf(next)
    if (saved <= 0) continue
    total -= saved
    result[index] = next
  }
  if (total <= maxChars) return result

  // 2. 仍超预算时截断旧正文；tool 已经处理过，块数组（带图片）不做截断。
  for (let index = 0; index < cutoff && total > maxChars; index += 1) {
    const message = result[index]!
    if (message.role === 'tool' || typeof message.content !== 'string') continue
    if (message.content.length <= truncateTo) continue
    const content = truncate(message.content, truncateTo)
    total -= message.content.length - content.length
    result[index] = { ...message, content }
  }
  if (total <= maxChars) return result

  // 3. 从最旧的前缀整段丢弃，直到回到预算内。
  let drop = 0
  while (drop < cutoff && total > maxChars) {
    total -= sizeOf(result[drop]!)
    drop += 1
  }
  // 不把孤立的 tool 消息留在开头。它前面的 assistant tool_calls 已经在前缀里
  // 被丢掉；即使这条 tool 落在“最近窗口”里，也必须一起丢，否则 provider 会以
  // “tool 消息必须回应前面的 tool_calls”拒绝整个请求。
  while (drop < result.length && result[drop]?.role === 'tool') {
    total -= sizeOf(result[drop]!)
    drop += 1
  }
  if (drop === 0) return result
  const marker: LlmMessage = {
    role: 'user',
    content: `[Earlier conversation omitted: ${drop} messages]`,
  }
  return [marker, ...result.slice(drop)]
}
