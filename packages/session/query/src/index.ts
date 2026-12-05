/**
 * 跨会话搜索：直接读 `<home>/sessions/*.jsonl` 与标题旁路文件，不创建 context。
 *
 * 大小写不敏感的字面匹配（可选 `regex`），搜索显式标题、user/assistant/tool
 * 的文本；每条命中带 `{ seq, type, snippet }`，会话内和全局条数都有界。
 * 坏 JSONL 行不中断搜索：跳过并在结果里报告 `skippedLines`；整个会话文件读
 * 不了时返回一条带 `error` 的空结果，而不是静默消失。
 *
 * @module @new-harness/session-query
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { sessionMetaFile } from '@new-harness/session-persistence-jsonl'

/** 一条命中。 */
export interface SessionSearchMatch {
  /** 事件 seq；标题命中为 -1。 */
  readonly seq: number
  /** 命中来源。 */
  readonly type: 'user' | 'assistant' | 'tool' | 'title'
  /** 有界长度的单行摘要。 */
  readonly snippet: string
}

/** 一个会话的命中结果。 */
export interface SessionSearchResult {
  /** 会话 id。 */
  readonly sessionId: string
  /** 会话标题；没有标题时省略。 */
  readonly title?: string
  /** 命中，按 seq 升序；标题总是排在最前。 */
  readonly matches: readonly SessionSearchMatch[]
  /** 会话文件最后修改时间（epoch 毫秒）。 */
  readonly updatedAt?: number
  /** 因 JSON 损坏而跳过的行数；只有大于 0 时出现。 */
  readonly skippedLines?: number
  /** 会话文件读取/解析失败的原因；此时 `matches` 为空。 */
  readonly error?: string
}

/** `searchSessions()` 的选项。 */
export interface SearchSessionsOptions {
  /** 最多返回多少条命中（跨会话合计）；默认 50。 */
  readonly limit?: number
  /** 每个会话最多返回多少条命中；默认 5。 */
  readonly perSession?: number
  /** snippet 的最大字符数；默认 160，允许 40–1000。 */
  readonly snippetLength?: number
  /** 把查询当正则（大小写不敏感）；默认按字面量。 */
  readonly regex?: boolean
}

/** 默认总命中上限。 */
const DEFAULT_LIMIT = 50

/** 默认单会话命中上限。 */
const DEFAULT_PER_SESSION = 5

/** 默认 snippet 长度。 */
const DEFAULT_SNIPPET_LENGTH = 160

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
 * 截取命中位置附近的有界单行摘要。
 * @param text - 原文。
 * @param query - 查询。
 * @param regex - 是否正则。
 * @param maxLength - 最大字符数。
 * @returns 摘要。
 */
function snippetOf(text: string, query: string, regex: boolean, maxLength: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length === 0) return ''
  let index = -1
  let matchLength = query.length
  if (regex) {
    const match = new RegExp(query, 'i').exec(flat)
    index = match?.index ?? -1
    matchLength = match?.[0].length ?? 0
  } else {
    index = flat.toLowerCase().indexOf(query.toLowerCase())
  }
  if (index < 0) {
    return flat.length > maxLength ? `${flat.slice(0, maxLength - 1)}…` : flat
  }
  const room = Math.max(0, maxLength - matchLength)
  const before = Math.floor(room / 2)
  const after = room - before
  const start = Math.max(0, index - before)
  const end = Math.min(flat.length, index + matchLength + after)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < flat.length ? '…' : ''
  return `${prefix}${flat.slice(start, end)}${suffix}`.slice(0, maxLength)
}

/**
 * 读标题：优先 `<id>.meta.json` 的显式标题，再回落会话 header 里的 title。
 * @param home - harness home。
 * @param sessionId - 会话 id。
 * @returns 标题；没有时为 undefined。
 */
async function readTitle(home: string, sessionId: string): Promise<string | undefined> {
  try {
    const sidecar = JSON.parse(await readFile(sessionMetaFile(home, sessionId), 'utf8')) as { title?: unknown }
    if (typeof sidecar.title === 'string' && sidecar.title.trim() !== '') return sidecar.title
  } catch {
    // 没有旁路文件或形状不对时回落 header。
  }
  try {
    const first = (await readFile(join(home, 'sessions', `${sessionId}.jsonl`), 'utf8')).split('\n')[0]
    const header = JSON.parse(first ?? '{}') as { session?: { title?: unknown } }
    if (typeof header.session?.title === 'string' && header.session.title.trim() !== '') return header.session.title
  } catch {
    // 坏 header 由调用方的读取错误路径报告。
  }
  return undefined
}

/**
 * 搜索一个 home 下的全部会话。
 *
 * 会话按文件修改时间从新到旧；每个会话内标题命中排在事件命中之前，事件按
 * seq 升序。`limit` 是跨会话总命中上限，达到后停止扫描。
 * @param home - harness home。
 * @param query - 非空查询文本。
 * @param options - 上限、单会话上限、snippet 长度与正则开关。
 * @returns 命中的会话；无命中时为空数组。
 */
export async function searchSessions(
  home: string,
  query: string,
  options: SearchSessionsOptions = {},
): Promise<readonly SessionSearchResult[]> {
  if (typeof query !== 'string' || query.trim().length === 0) throw new Error('search query must be non-empty')
  const regex = options.regex ?? false
  const limit = options.limit ?? DEFAULT_LIMIT
  const perSession = options.perSession ?? DEFAULT_PER_SESSION
  const snippetLength = Math.min(1_000, Math.max(40, options.snippetLength ?? DEFAULT_SNIPPET_LENGTH))
  if (!Number.isInteger(limit) || limit <= 0) throw new Error('search limit must be a positive integer')
  if (!Number.isInteger(perSession) || perSession <= 0) throw new Error('perSession must be a positive integer')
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
    try {
      const info = await stat(join(dir, name))
      sessions.push({ id: name.slice(0, -'.jsonl'.length), updatedAt: info.mtimeMs })
    } catch {
      // 扫描期间被删除：跳过这一条即可。
    }
  }
  sessions.sort((left, right) => right.updatedAt - left.updatedAt)
  const results: SessionSearchResult[] = []
  let total = 0
  for (const session of sessions) {
    if (total >= limit) break
    const file = join(dir, `${session.id}.jsonl`)
    let text: string
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      results.push({
        sessionId: session.id,
        matches: [],
        updatedAt: session.updatedAt,
        error: `cannot read session file: ${error instanceof Error ? error.message : String(error)}`,
      })
      continue
    }
    const title = await readTitle(home, session.id)
    const sessionMatches: SessionSearchMatch[] = []
    let skippedLines = 0
    if (title !== undefined && matches(title) && sessionMatches.length < perSession) {
      sessionMatches.push({ seq: -1, type: 'title', snippet: snippetOf(title, query, regex, snippetLength) })
    }
    const lines = text.split('\n')
    // 第一行是 header；坏 header 仍然算一行坏行，但事件行继续尝试。
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!
      if (line.trim().length === 0) continue
      let event: StoredEvent
      try {
        event = JSON.parse(line) as StoredEvent
      } catch {
        skippedLines += 1
        continue
      }
      if (index === 0) continue
      if (typeof event.type !== 'string' || typeof event.seq !== 'number') continue
      const data = event.data as { content?: unknown } | undefined
      if (data === undefined || typeof data.content !== 'string') continue
      const type = event.type === 'user/message'
        ? 'user'
        : event.type === 'assistant/message'
          ? 'assistant'
          : event.type === 'tool/result' ? 'tool' : undefined
      if (type === undefined) continue
      if (!matches(data.content)) continue
      if (sessionMatches.length >= perSession || total + sessionMatches.length >= limit) break
      sessionMatches.push({ seq: event.seq, type, snippet: snippetOf(data.content, query, regex, snippetLength) })
    }
    if (sessionMatches.length === 0 && skippedLines === 0) continue
    total += sessionMatches.length
    results.push({
      sessionId: session.id,
      ...(title === undefined ? {} : { title }),
      matches: Object.freeze(sessionMatches),
      updatedAt: session.updatedAt,
      ...(skippedLines === 0 ? {} : { skippedLines }),
    })
  }
  return Object.freeze(results)
}
