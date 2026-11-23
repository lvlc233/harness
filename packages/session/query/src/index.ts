/**
 * 跨会话搜索：直接读 `<home>/sessions/*.jsonl` 与旁路元数据，不创建 context。
 *
 * 默认大小写不敏感的字面匹配；`regex: true` 时把查询当正则。只搜索
 * user/assistant/tool 的文本与显式标题，不搜索 ID、时间或元数据。
 *
 * @module @new-harness/session-query
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** 一条搜索命中。 */
export interface SessionSearchHit {
  /** 会话 id。 */
  readonly sessionId: string
  /** 会话标题；没有显式标题时省略。 */
  readonly title?: string
  /** 命中来源：消息角色或标题。 */
  readonly kind: 'user' | 'assistant' | 'tool' | 'title'
  /** event 的 seq；标题命中时为 -1。 */
  readonly seq: number
  /** 命中位置前后的一小段文本。 */
  readonly excerpt: string
  /** 会话文件最后修改时间。 */
  readonly updatedAt: number
}

/** `searchSessions()` 的选项。 */
export interface SearchSessionsOptions {
  /** 把查询当正则；默认按字面量、大小写不敏感。 */
  readonly regex?: boolean
  /** 最多返回多少条；默认 50。 */
  readonly limit?: number
  /** 每个会话最多返回多少条；默认 10。 */
  readonly perSession?: number
}

/** 默认总命中上限。 */
const DEFAULT_LIMIT = 50

/** 默认单会话命中上限。 */
const DEFAULT_PER_SESSION = 10

/** 文件里的最小事件形状。 */
interface StoredEvent {
  readonly seq?: unknown
  readonly type?: unknown
  readonly data?: unknown
}

/**
 * 构造匹配函数。
 * @param query - 查询文本。
 * @param regex - 是否按正则。
 * @returns 匹配函数。
 */
function matcher(query: string, regex: boolean): (text: string) => boolean {
  if (regex) {
    const pattern = new RegExp(query, 'i')
    return (text) => pattern.test(text)
  }
  const needle = query.toLowerCase()
  return (text) => text.toLowerCase().includes(needle)
}

/**
 * 截取命中位置附近的一段文本。
 * @param text - 原文。
 * @param query - 查询。
 * @param regex - 是否正则。
 * @returns 单行摘要。
 */
function excerptOf(text: string, query: string, regex: boolean): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  let index = -1
  if (regex) {
    const match = new RegExp(query, 'i').exec(flat)
    index = match?.index ?? -1
  } else {
    index = flat.toLowerCase().indexOf(query.toLowerCase())
  }
  if (index < 0) return flat.length > 140 ? `${flat.slice(0, 140)}…` : flat
  const start = Math.max(0, index - 50)
  const end = Math.min(flat.length, index + query.length + 70)
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}

/**
 * 读取一条会话文件的文本事件与标题。
 * @param file - JSONL 文件。
 * @param metaFile - 旁路元数据文件。
 * @returns 标题与候选文本片段。
 */
async function readEntries(file: string, metaFile: string): Promise<{ title?: string; entries: Array<{ kind: 'user' | 'assistant' | 'tool'; seq: number; text: string }> }> {
  let title: string | undefined
  try {
    const meta = JSON.parse(await readFile(metaFile, 'utf8')) as { title?: unknown }
    if (typeof meta.title === 'string' && meta.title.length > 0) title = meta.title
  } catch {
    // 元数据缺失或损坏时按没有标题处理。
  }
  const entries: Array<{ kind: 'user' | 'assistant' | 'tool'; seq: number; text: string }> = []
  const lines = (await readFile(file, 'utf8')).split('\n')
  for (const line of lines) {
    if (line.trim().length === 0) continue
    let event: StoredEvent
    try {
      event = JSON.parse(line) as StoredEvent
    } catch {
      continue
    }
    if (typeof event.type !== 'string' || typeof event.seq !== 'number') continue
    const data = event.data as { content?: unknown } | undefined
    if (data === undefined || typeof data.content !== 'string') continue
    if (event.type === 'user/message') entries.push({ kind: 'user', seq: event.seq, text: data.content })
    else if (event.type === 'assistant/message') entries.push({ kind: 'assistant', seq: event.seq, text: data.content })
    else if (event.type === 'tool/result') entries.push({ kind: 'tool', seq: event.seq, text: data.content })
  }
  return { title, entries }
}

/**
 * 搜索一个 home 下的全部会话。
 * @param home - harness home。
 * @param query - 查询文本。
 * @param options - 正则、上限。
 * @returns 命中，按会话修改时间从新到旧。
 */
export async function searchSessions(
  home: string,
  query: string,
  options: SearchSessionsOptions = {},
): Promise<readonly SessionSearchHit[]> {
  if (query.trim().length === 0) throw new Error('search query must be non-empty')
  const regex = options.regex ?? false
  const limit = options.limit ?? DEFAULT_LIMIT
  const perSession = options.perSession ?? DEFAULT_PER_SESSION
  const matches = matcher(query, regex)
  const dir = join(home, 'sessions')
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze([])
    throw error
  }
  const sessions: Array<{ id: string; updatedAt: number }> = []
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue
    const info = await stat(join(dir, name))
    sessions.push({ id: name.slice(0, -'.jsonl'.length), updatedAt: info.mtimeMs })
  }
  sessions.sort((left, right) => right.updatedAt - left.updatedAt)

  const hits: SessionSearchHit[] = []
  for (const session of sessions) {
    if (hits.length >= limit) break
    const file = join(dir, `${session.id}.jsonl`)
    const metaFile = join(dir, `${session.id}.meta.json`)
    let loaded
    try {
      loaded = await readEntries(file, metaFile)
    } catch {
      continue
    }
    if (loaded.title !== undefined && matches(loaded.title)) {
      hits.push({
        sessionId: session.id,
        title: loaded.title,
        kind: 'title',
        seq: -1,
        excerpt: excerptOf(loaded.title, query, regex),
        updatedAt: session.updatedAt,
      })
    }
    let count = 0
    for (const entry of loaded.entries) {
      if (count >= perSession || hits.length >= limit) break
      if (!matches(entry.text)) continue
      hits.push({
        sessionId: session.id,
        ...(loaded.title === undefined ? {} : { title: loaded.title }),
        kind: entry.kind,
        seq: entry.seq,
        excerpt: excerptOf(entry.text, query, regex),
        updatedAt: session.updatedAt,
      })
      count += 1
    }
  }
  return Object.freeze(hits)
}
