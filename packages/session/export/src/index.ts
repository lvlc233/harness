/**
 * 会话导出：把 `<home>/sessions/<id>.jsonl` 与侧车元数据转成 Markdown。
 *
 * 只读文件，不恢复 record；消息、工具调用、工具结果按 seq 顺序输出。
 * 损坏的行被跳过，导出不会因为一条坏事件失败。
 *
 * @module @new-harness/session-export
 */

import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** 一次导出的结果。 */
export interface SessionExport {
  /** 会话 id。 */
  readonly sessionId: string
  /** 显式标题；没有时省略。 */
  readonly title?: string
  /** Markdown 文本。 */
  readonly markdown: string
}

/** JSONL 里的最小事件形状。 */
interface StoredEvent {
  readonly seq?: unknown
  readonly time?: unknown
  readonly type?: unknown
  readonly data?: unknown
}

/**
 * 读取侧车标题。
 * @param home - harness home。
 * @param sessionId - 会话 id。
 * @returns 标题。
 */
async function readTitle(home: string, sessionId: string): Promise<string | undefined> {
  try {
    const meta = JSON.parse(await readFile(join(home, 'sessions', `${sessionId}.meta.json`), 'utf8')) as {
      title?: unknown
    }
    return typeof meta.title === 'string' && meta.title.length > 0 ? meta.title : undefined
  } catch {
    return undefined
  }
}

/**
 * 把时间戳格式化成可读文本。
 * @param value - epoch 毫秒。
 * @returns ISO 文本；无效时为空串。
 */
function stamp(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) ? new Date(value).toISOString() : ''
}

/**
 * 导出会话为 Markdown。
 * @param home - harness home。
 * @param sessionId - 会话 id。
 * @returns 导出结果。
 */
export async function exportSession(home: string, sessionId: string): Promise<SessionExport> {
  if (!/^[a-zA-Z0-9._-]+$/.test(sessionId) || sessionId.includes('..')) {
    throw new Error(`invalid session id "${sessionId}"`)
  }
  const file = join(home, 'sessions', `${sessionId}.jsonl`)
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`session "${sessionId}" not found`)
    throw error
  }
  const info = await stat(file)
  const title = await readTitle(home, sessionId)
  const lines: string[] = [`# ${title ?? sessionId}`, '']
  lines.push(`- Session: \`${sessionId}\``)
  lines.push(`- Updated: ${new Date(info.mtimeMs).toISOString()}`)
  lines.push('')

  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    let event: StoredEvent
    try {
      event = JSON.parse(line) as StoredEvent
    } catch {
      continue
    }
    if (typeof event.type !== 'string' || typeof event.seq !== 'number') continue
    const data = event.data as Record<string, unknown> | undefined
    if (data === undefined) continue
    const time = stamp(event.time)
    if (event.type === 'user/message') {
      lines.push(`## User${time === '' ? '' : ` · ${time}`}`, '', String(data.content ?? ''), '')
    } else if (event.type === 'assistant/message') {
      lines.push(`## Assistant${time === '' ? '' : ` · ${time}`}`, '', String(data.content ?? ''), '')
      const calls = Array.isArray(data.toolCalls) ? data.toolCalls : []
      for (const call of calls) {
        const value = call as { name?: unknown; arguments?: unknown }
        lines.push(`- tool call: \`${String(value.name ?? '')}\` \`${String(value.arguments ?? '')}\``)
      }
      if (calls.length > 0) lines.push('')
    } else if (event.type === 'tool/result') {
      const marker = data.isError === true ? 'tool error' : 'tool result'
      lines.push(`> ${marker}: ${String(data.content ?? '')}`, '')
    }
  }
  return { sessionId, ...(title === undefined ? {} : { title }), markdown: lines.join('\n') }
}
