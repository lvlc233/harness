/**
 * 基于模型的历史压缩：把旧前缀交给模型摘要，保留最近消息。
 *
 * 只在总大小超预算时调用模型；摘要边界选在最近的 user 消息，保证前缀是
 * 完整历史、不会出现悬空 tool 调用。模型失败时退回确定性压缩。
 *
 * @module @new-harness/compaction-summary
 */

import { compactMessages } from '@new-harness/compaction-basic'
import type { LlmContent, LlmMessage, ModelRoute } from '@new-harness/llm'

/** 压缩器需要的模型调用面；`LlmRegistry` 满足这个形状。 */
export interface SummarizerLlm {
  /**
   * 一次完整调用。
   * @param request - 路由与消息。
   * @returns 聚合后的回复。
   */
  call(request: {
    readonly route: ModelRoute
    readonly messages: readonly LlmMessage[]
  }): Promise<{ readonly text: string }>
}

/** `createSummarizingCompactor()` 的选项。 */
export interface SummarizingCompactorOptions {
  /** 模型调用面。 */
  readonly llm: SummarizerLlm
  /** 摘要调用使用的路由。 */
  readonly route: ModelRoute
  /** 历史总字符预算；默认 24_000。 */
  readonly maxChars?: number
  /** 最近多少条不参与摘要；默认 8。 */
  readonly keepRecentMessages?: number
  /** 摘要正文上限；默认 2_000 字符。 */
  readonly summaryMaxChars?: number
}

/** 默认预算。 */
const DEFAULT_MAX_CHARS = 24_000

/** 默认保留最近条数。 */
const DEFAULT_KEEP_RECENT = 8

/** 默认摘要上限。 */
const DEFAULT_SUMMARY_MAX = 2_000

/**
 * 估算一段正文占用的字符数：块数组只累加文本块，图片字节不计入预算。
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
 * 估算一条消息的字符数。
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
 * 创建摘要压缩器。
 * @param options - 模型、路由与预算。
 * @returns 可交给 `LoopBinding.compact` 的异步函数。
 */
export function createSummarizingCompactor(
  options: SummarizingCompactorOptions,
): (messages: readonly LlmMessage[]) => Promise<readonly LlmMessage[]> {
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS
  const keepRecent = options.keepRecentMessages ?? DEFAULT_KEEP_RECENT
  const summaryMaxChars = options.summaryMaxChars ?? DEFAULT_SUMMARY_MAX
  const fallback = (messages: readonly LlmMessage[]): readonly LlmMessage[] => (
    compactMessages(messages, { maxChars, keepRecentMessages: keepRecent })
  )

  return async (messages: readonly LlmMessage[]): Promise<readonly LlmMessage[]> => {
    const total = messages.reduce((sum, message) => sum + sizeOf(message), 0)
    if (total <= maxChars) return messages

    // 摘要边界放在最近的 user 消息；没有可切的位置就不冒险。
    let cut = Math.max(1, messages.length - keepRecent)
    while (cut < messages.length && messages[cut]!.role !== 'user') cut += 1
    if (cut >= messages.length) return fallback(messages)
    const older = messages.slice(0, cut)
    const recent = messages.slice(cut)
    if (older.length === 0) return messages

    try {
      const reply = await options.llm.call({
        route: options.route,
        messages: [
          {
            role: 'system',
            content: [
              'Summarize the earlier conversation for continuity.',
              'Keep decisions, file paths, tool outcomes, and open tasks.',
              `Plain text, at most ${summaryMaxChars} characters.`,
            ].join(' '),
          },
          ...older,
        ],
      })
      const summary = reply.text.trim()
      if (summary.length === 0) return fallback(messages)
      const text = summary.length > summaryMaxChars ? `${summary.slice(0, summaryMaxChars)}…` : summary
      return [
        { role: 'user', content: `[Summary of earlier conversation]\n${text}` },
        ...recent,
      ]
    } catch {
      return fallback(messages)
    }
  }
}
