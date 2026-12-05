/**
 * 跨会话搜索：按 home 懒加载的内存索引 + 有界匹配。
 *
 * 索引只在第一次查询该 home 时按需构建：`sessions/*.jsonl` 解析成「可搜索文本
 * 条目」，之后每次查询只 `stat` 文件元数据；`mtime + size` 变了才重新解析那一个
 * 文件。搜索从不重读未变化文件的内容。
 *
 * 大小写不敏感的字面匹配（可选 `regex`），搜索会话 header 的标题与
 * user/assistant/tool 的文本；每条命中带 `{ seq, type, snippet }`，会话内和全局
 * 条数都有界。坏 JSONL 行不中断搜索：跳过并在结果里报告 `skippedLines`；整个
 * 会话文件读不了时返回一条带 `error` 的空结果，而不是静默消失。
 *
 * 索引只在内存里（不落盘，进程退出即丢），按 home 的绝对路径分桶。`mtime +
 * size` 的粒度意味着同一毫秒内被改成同样大小的文件理论上可能漏判，可调用
 * `clearSessionIndex()` 强制重建。
 *
 * @module @new-harness/session-query
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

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

/** 一个 home 的内存搜索索引统计；测试与诊断用。 */
export interface SessionIndexStats {
  /** 索引对应的绝对 home 路径。 */
  readonly home: string
  /** 索引里缓存了多少个会话文件。 */
  readonly sessions: number
  /** 累计解析文件的次数（首次构建与失效重建都算）。 */
  readonly parses: number
  /** 累计复用缓存条目的次数（文件的 mtime/size 没变）。 */
  readonly reuses: number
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

/** 索引里一条可搜索的事件文本。 */
interface IndexedEntry {
  /** 事件 seq。 */
  readonly seq: number
  /** 命中来源标签。 */
  readonly type: 'user' | 'assistant' | 'tool'
  /** 原始文本（未经 snippet 截断）。 */
  readonly text: string
}

/** 索引里一个会话文件的解析结果。 */
interface IndexedSession {
  /** 失效键：jsonl 与标题旁路文件的 mtime/size 组合。 */
  readonly key: string
  /** 会话标题；没有时为 undefined。 */
  readonly title?: string
  /** 事件文本条目，按文件顺序（seq 升序）。 */
  readonly entries: readonly IndexedEntry[]
  /** 坏行计数。 */
  readonly skippedLines: number
  /** 文件读不了时的原因；此时 `entries` 为空。 */
  readonly error?: string
}

/** 一个 home 的索引。 */
interface HomeIndex {
  /** 会话 id → 解析结果。 */
  readonly sessions: Map<string, IndexedSession>
  /** 累计解析文件次数。 */
  parses: number
  /** 累计复用缓存次数。 */
  reuses: number
}

/** 进程内索引表；key 是 home 的绝对路径。 */
const indexes = new Map<string, HomeIndex>()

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
 * 取一个 home 的索引；没有就建一个。
 * @param home - home 的绝对路径。
 * @returns 索引。
 */
function indexFor(home: string): HomeIndex {
  const existing = indexes.get(home)
  if (existing !== undefined) return existing
  const created: HomeIndex = { sessions: new Map(), parses: 0, reuses: 0 }
  indexes.set(home, created)
  return created
}

/**
 * 读会话标题：只认会话 header 的 `session.title`。
 *
 * `<id>.meta.json` 旁路标题属于旧格式，不再读取、也不回落；标题的唯一来源是
 * 会话文件本身。
 * @param text - 会话文件全文（已读到）。
 * @returns 标题；没有时为 undefined。
 */
function titleOf(text: string): string | undefined {
  try {
    const first = text.split('\n')[0]
    const header = JSON.parse(first ?? '{}') as { session?: { title?: unknown } }
    if (typeof header.session?.title === 'string' && header.session.title.trim() !== '') return header.session.title
  } catch {
    // 坏 header 由调用方的读取错误路径报告。
  }
  return undefined
}

/**
 * 把一个会话文件解析成索引条目。
 *
 * 这里是唯一读取会话正文的地方：文件读不了时只记 `error`；坏行只计数，不让
 * 整个 home 的搜索失败。
 * @param home - harness home。
 * @param sessionId - 会话 id。
 * @param key - 失效键（mtime/size）。
 * @returns 索引条目。
 */
async function buildSession(home: string, sessionId: string, key: string): Promise<IndexedSession> {
  const file = join(home, 'sessions', `${sessionId}.jsonl`)
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    return Object.freeze({
      key,
      entries: Object.freeze([]),
      skippedLines: 0,
      error: `cannot read session file: ${error instanceof Error ? error.message : String(error)}`,
    })
  }
  const title = titleOf(text)
  const entries: IndexedEntry[] = []
  let skippedLines = 0
  const lines = text.split('\n')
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
    // 第一行是 header；坏 header 仍然算一行坏行，但事件行继续尝试。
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
    entries.push(Object.freeze({ seq: event.seq, type, text: data.content }))
  }
  return Object.freeze({
    key,
    ...(title === undefined ? {} : { title }),
    entries: Object.freeze(entries),
    skippedLines,
  })
}

/**
 * 取（必要时重建）一个会话的索引条目。
 * @param index - home 索引。
 * @param home - harness home。
 * @param sessionId - 会话 id。
 * @param key - 当前的失效键。
 * @returns 索引条目。
 */
async function indexedSession(
  index: HomeIndex,
  home: string,
  sessionId: string,
  key: string,
): Promise<IndexedSession> {
  const cached = index.sessions.get(sessionId)
  if (cached !== undefined && cached.key === key) {
    index.reuses += 1
    return cached
  }
  const built = await buildSession(home, sessionId, key)
  index.sessions.set(sessionId, built)
  index.parses += 1
  return built
}

/**
 * 搜索一个 home 下的全部会话。
 *
 * 会话按文件修改时间从新到旧；每个会话内标题命中排在事件命中之前，事件按
 * seq 升序。`limit` 是跨会话总命中上限，达到后停止扫描（也就不会再为后面的
 * 文件建索引）。索引按 `mtime + size` 失效，未变化的文件不会重新解析。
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
  const root = resolve(home)
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      indexes.delete(root)
      return Object.freeze([])
    }
    throw error
  }
  const index = indexFor(root)
  // 只做元数据扫描：判断哪些文件需要解析；正文只在失效时读。
  const sessions: Array<{ id: string; updatedAt: number; key: string }> = []
  const present = new Set<string>()
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue
    const id = name.slice(0, -'.jsonl'.length)
    try {
      const info = await stat(join(dir, name))
      present.add(id)
      const key = `${info.mtimeMs}:${info.size}`
      sessions.push({ id, updatedAt: info.mtimeMs, key })
    } catch {
      // 扫描期间被删除：跳过这一条即可。
    }
  }
  // 已经从目录消失的会话不再占内存。
  for (const id of [...index.sessions.keys()]) {
    if (!present.has(id)) index.sessions.delete(id)
  }
  sessions.sort((left, right) => right.updatedAt - left.updatedAt)
  const results: SessionSearchResult[] = []
  let total = 0
  for (const session of sessions) {
    if (total >= limit) break
    const cached = await indexedSession(index, home, session.id, session.key)
    if (cached.error !== undefined) {
      results.push({
        sessionId: session.id,
        matches: [],
        updatedAt: session.updatedAt,
        error: cached.error,
      })
      continue
    }
    const title = cached.title
    const sessionMatches: SessionSearchMatch[] = []
    const skippedLines = cached.skippedLines
    if (title !== undefined && matches(title) && sessionMatches.length < perSession) {
      sessionMatches.push({ seq: -1, type: 'title', snippet: snippetOf(title, query, regex, snippetLength) })
    }
    for (const entry of cached.entries) {
      if (!matches(entry.text)) continue
      if (sessionMatches.length >= perSession || total + sessionMatches.length >= limit) break
      sessionMatches.push({ seq: entry.seq, type: entry.type, snippet: snippetOf(entry.text, query, regex, snippetLength) })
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

/**
 * 读一个 home 的内存索引统计。
 * @param home - harness home。
 * @returns 统计；没有索引时会话数为 0、计数为 0。
 */
export function sessionIndexStats(home: string): SessionIndexStats {
  const root = resolve(home)
  const index = indexes.get(root)
  return Object.freeze({
    home: root,
    sessions: index?.sessions.size ?? 0,
    parses: index?.parses ?? 0,
    reuses: index?.reuses ?? 0,
  })
}

/**
 * 丢掉一个 home 的内存索引；省略 home 时清空全部。
 * @param home - 要清掉的 home；省略表示全部。
 */
export function clearSessionIndex(home?: string): void {
  if (home === undefined) {
    indexes.clear()
    return
  }
  indexes.delete(resolve(home))
}
