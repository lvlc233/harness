/**
 * 反馈：把用户对回答的评价追加到 `<home>/feedback.jsonl`。
 *
 * 一行一条 JSON；读取时跳过坏行。工具只记录，不做分析或上传。
 *
 * @module @new-harness/feedback
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from 'cordis'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** 一条反馈。 */
export interface FeedbackEntry {
  /** 写入时间（epoch 毫秒）。 */
  readonly at: number
  /** 会话 id。 */
  readonly sessionId?: string
  /** 反馈文本。 */
  readonly message: string
  /** 可选评分 1–5。 */
  readonly rating?: number
}

/** `appendFeedback()` 的选项。 */
export interface AppendFeedbackOptions {
  /** 关联的会话 id。 */
  readonly sessionId?: string
  /** 可选评分 1–5。 */
  readonly rating?: number
  /** 当前时间来源；测试用。 */
  readonly now?: () => number
}

/**
 * 反馈文件路径。
 * @param home - harness home。
 * @returns 绝对路径。
 */
export function feedbackFile(home: string): string {
  return join(home, 'feedback.jsonl')
}

/**
 * 追加一条反馈。
 * @param home - harness home。
 * @param message - 反馈文本。
 * @param options - 会话与时间来源。
 * @returns 写入的条目。
 */
export async function appendFeedback(
  home: string,
  message: string,
  options: AppendFeedbackOptions = {},
): Promise<FeedbackEntry> {
  if (typeof message !== 'string' || message.trim().length === 0) {
    throw new Error('feedback message must be non-empty')
  }
  const entry: FeedbackEntry = Object.freeze({
    at: (options.now ?? Date.now)(),
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    ...(options.rating === undefined ? {} : { rating: options.rating }),
    message: message.trim(),
  })
  await mkdir(home, { recursive: true })
  await appendFile(feedbackFile(home), JSON.stringify(entry) + '\n', 'utf8')
  return entry
}

/**
 * 读取全部反馈；坏行被跳过。
 * @param home - harness home。
 * @returns 反馈数组。
 */
export async function readFeedback(home: string): Promise<readonly FeedbackEntry[]> {
  let text: string
  try {
    text = await readFile(feedbackFile(home), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze([])
    throw error
  }
  const entries: FeedbackEntry[] = []
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    try {
      const value = JSON.parse(line) as FeedbackEntry
      if (typeof value.at === 'number' && typeof value.message === 'string') entries.push(value)
    } catch {
      // 跳过损坏行。
    }
  }
  return Object.freeze(entries)
}

/**
 * 挂载 `feedback` 工具。
 * @param ctx - 拥有 tools 服务的 context。
 * @param options - home 与可选 sessionId。
 * @returns 移除该工具的 disposer。
 */
export function mountFeedbackTool(
  ctx: Context,
  options: { home: string; sessionId?: string; now?: () => number },
): () => void {
  const tool: ToolDefinition = {
    name: 'feedback',
    description: 'Record user feedback about the current answer.',
    parameters: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Feedback text.' },
        rating: { type: 'number', description: 'Optional rating from 1 to 5.' },
      },
      required: ['message'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const value = input as Record<string, unknown>
      if (typeof value.message !== 'string' || value.message.trim().length === 0) {
        throw new Error('"message" must be a non-empty string')
      }
      if (
        value.rating !== undefined
        && (typeof value.rating !== 'number' || !Number.isInteger(value.rating) || value.rating < 1 || value.rating > 5)
      ) {
        throw new Error('"rating" must be an integer from 1 to 5')
      }
      const entry = await appendFeedback(options.home, value.message, {
        ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
        ...(value.rating === undefined ? {} : { rating: value.rating as number }),
        ...(options.now === undefined ? {} : { now: options.now }),
      })
      return { content: `feedback recorded at ${new Date(entry.at).toISOString()}` }
    },
  }
  return ctx.tools.declare(tool)
}
