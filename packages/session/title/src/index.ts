/**
 * 会话标题：从第一条 user 消息派生一个短标题并写入侧车元数据。
 *
 * 只在没有显式标题时写入；已经有标题的会话（恢复或手动设置）不会被覆盖。
 * 标题是纯文本：压成一行，超出上限截断。
 *
 * @module @new-harness/session-title
 */

import type { Context } from 'cordis'
import type { Record } from '@new-harness/record'
import type { SessionPersistenceService } from '@new-harness/session-persistence'
import { readSessionMeta } from '@new-harness/session-persistence-jsonl'

/** 默认标题长度上限。 */
const DEFAULT_MAX_LENGTH = 60

/**
 * 从一条消息派生标题。
 * @param text - 第一条用户消息。
 * @param max - 最大字符数。
 * @returns 单行标题；空输入返回空串。
 */
export function deriveTitle(text: string, max = DEFAULT_MAX_LENGTH): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length === 0) return ''
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/** 自动标题的选项。 */
export interface AutoTitleOptions {
  /** harness home。 */
  readonly home: string
  /** 要观察的 record。 */
  readonly record: Record
  /** 持久化服务；按 seam 的接口接收，不依赖具体后端。 */
  readonly persistence: SessionPersistenceService
  /** 标题长度上限。 */
  readonly maxLength?: number
  /**
   * 第一条 user/message 处理完（写入、跳过或读失败）后的回调。
   *
   * 参数是真正写进侧车的标题；已有标题、空消息或读失败时为 undefined。测试与
   * 宿主用它确定异步写入已经结束，不需要轮询侧车文件。
   */
  readonly onSettled?: (title: string | undefined) => void
}

/**
 * 监听第一条 user 消息并写入标题。
 *
 * 返回的 disposer 用于提前停止监听；正常情况下随 context 释放。
 * @param ctx - 拥有 record 事件的 context。
 * @param options - home、record 与持久化。
 * @returns 停止监听的 disposer。
 */
export function watchAutoTitle(ctx: Context, options: AutoTitleOptions): () => void {
  let done = false
  const off = ctx.on('record/append', (record, event) => {
    if (done || record.id !== options.record.id || event.type !== 'user/message') return
    done = true
    const content = (event.data as { content?: unknown }).content
    if (typeof content !== 'string') {
      options.onSettled?.(undefined)
      return
    }
    const title = deriveTitle(content, options.maxLength ?? DEFAULT_MAX_LENGTH)
    if (title.length === 0) {
      options.onSettled?.(undefined)
      return
    }
    void (async () => {
      let written: string | undefined
      try {
        const meta = await readSessionMeta(options.home, String(record.id))
        if (meta.title !== undefined) return
        await options.persistence.setTitle(String(record.id), title)
        written = title
      } finally {
        // 无论写入、跳过还是失败都通知一次：调用方据此等待，而不是轮询。
        options.onSettled?.(written)
      }
    })()
  })
  return off
}
