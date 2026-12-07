/**
 * 检查点消息的框定：写进历史的 user 消息文本，以及识别它用的前缀。
 *
 * 框定是契约常量：模型之后每一步真正看到的就是这条消息。摘要正文由模型
 * 产出，拼好之后原样入库，所以「模型当时看到的那条消息」在日志里只有一份
 * 来源。
 *
 * @module @new-harness/compaction/checkpoint
 */

import type { Message } from '@new-harness/record'

/** 检查点消息固定以这段文本开头。 */
export const CHECKPOINT_FRAME_PREFIX = '[上下文检查点]'

/** 检查点消息的框定文本（不含摘要正文）。 */
export const CHECKPOINT_FRAME = `${CHECKPOINT_FRAME_PREFIX} 以下是本会话早前历史的压缩记录，用于接续工作。`
  + '把它当作已经建立的背景，从这条消息之后的内容直接继续；不要复述、确认或评论这份检查点。'

/**
 * 把摘要正文包进检查点框定。
 * @param summary - 模型返回的检查点正文。
 * @returns 写进 `replace.message.content` 的完整文本。
 */
export function checkpointContent(summary: string): string {
  return `${CHECKPOINT_FRAME}\n\n<checkpoint>\n${summary.trim()}\n</checkpoint>`
}

/**
 * 判断一条派生消息是不是检查点消息。
 * @param message - 派生消息。
 * @returns user 消息且正文以检查点前缀开头时为 true。
 */
export function isCheckpointMessage(message: Message): boolean {
  return message.role === 'user' && message.content.startsWith(CHECKPOINT_FRAME_PREFIX)
}
