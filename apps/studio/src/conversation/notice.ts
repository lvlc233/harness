/** 宿主在同一会话已有运行时的 409 原文片段（`POST /api/chat`）。 */
const BUSY_PATTERN = /agent is busy/i

/** 一条系统提示在对话里的呈现。 */
export interface NoticePresentation {
  /** 给用户读的一句话。 */
  readonly message: string
  /** 需要收进「详情」的原始文本；没有做映射时 undefined。 */
  readonly detail?: string
}

/**
 * 把系统提示原文映射成一句可读的话。
 *
 * 只做文案映射：不改状态、不重试、不假装请求成功。认不出的原文原样返回，
 * 一个字都不改写。
 * @param text - store 写进 notice 的原文。
 * @returns 展示句，以及映射时保留的原始详情。
 */
export function noticePresentation(text: string): NoticePresentation {
  if (BUSY_PATTERN.test(text)) {
    return {
      message: '上一轮还在结束，请稍候再发送。',
      detail: text,
    }
  }
  return { message: text }
}
