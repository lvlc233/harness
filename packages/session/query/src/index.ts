/**
 * 跨会话搜索：唯一数据源是 `sessions/*.jsonl`，每次查询流式逐行扫描。
 *
 * 扫描器按行读会话文件：第一行 header 取 `session.title`；之后只对
 * `user/message`、`assistant/message`、`tool/result` 这三类文本事件行做
 * JSON.parse，`request/header`、`request/snapshot`、`assistant/attempt` 等
 * 生命周期行按行首的 `"type"` 前缀直接跳过，不解析、不建索引。
 *
 * 大小写不敏感的字面匹配（可选 `regex`），搜索会话标题与消息文本；每条命中带
 * `{ seq, type, snippet }`，会话内和全局条数都有界。坏 JSONL 行不中断搜索：
 * 跳过并在结果里报告 `skippedLines`；整个会话文件读不了时返回一条带 `error`
 * 的空结果，而不是静默消失。
 *
 * 不落盘也不在内存里缓存派生状态：每次查询都从会话文件本身算。
 *
 * @module @new-harness/session-query
 */

import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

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

/** 识别事件类型时只看行首这么多字符；`{"seq":…,"time":…,"type":"…"}` 一定落在其中。 */
const TYPE_PREFIX_LENGTH = 80

/** 文件里的最小事件形状。 */
interface StoredEvent {
  readonly seq?: unknown
  readonly type?: unknown
  readonly data?: unknown
}

/** 扫描出的一条可搜索文本。 */
interface ScannedEntry {
  /** 事件 seq。 */
  readonly seq: number
  /** 命中来源标签。 */
  readonly type: 'user' | 'assistant' | 'tool'
  /** 原始文本（未经 snippet 截断）。 */
  readonly text: string
}

/** 一个会话文件的扫描结果。 */
interface ScannedSession {
  /** 会话标题；没有时为 undefined。 */
  readonly title?: string
  /** 事件文本条目，按文件顺序（seq 升序）。 */
  readonly entries: readonly ScannedEntry[]
  /** 坏行计数。 */
  readonly skippedLines: number
  /** 文件读不了时的原因；此时没有条目。 */
  readonly error?: string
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
 * 把事件类型映射成命中来源；只认三条消息事件。
 * @param value - 事件类型。
 * @returns 命中来源；不是消息事件时为 undefined。
 */
function messageType(value: unknown): ScannedEntry['type'] | undefined {
  if (value === 'user/message') return 'user'
  if (value === 'assistant/message') return 'assistant'
  if (value === 'tool/result') return 'tool'
  return undefined
}

/**
 * 从行首前缀取事件类型，不解析整行。
 * @param line - 一行 JSONL。
 * @returns 类型名；前缀里没有完整类型名时为 undefined。
 */
function typeFromPrefix(line: string): string | undefined {
  const prefix = line.length <= TYPE_PREFIX_LENGTH ? line : line.slice(0, TYPE_PREFIX_LENGTH)
  const anchor = prefix.indexOf('"type":"')
  if (anchor < 0) return undefined
  const start = anchor + '"type":"'.length
  const end = prefix.indexOf('"', start)
  if (end < 0) return undefined
  return prefix.slice(start, end)
}

/**
 * 判断一行是否可以跳过解析。
 *
 * 类型前缀不是三条消息事件之一、且整行以 `}` 收尾（完整事件行）时返回 true；
 * 前缀不认识或行看起来被截断时返回 false，交给 JSON.parse 决定是否计入坏行。
 * @param line - 一行 JSONL。
 * @returns 是否跳过解析。
 */
function skippableEventLine(line: string): boolean {
  const type = typeFromPrefix(line)
  if (type === undefined || messageType(type) !== undefined) return false
  return line.endsWith('}')
}

/**
 * 流式扫描一个会话文件。
 *
 * 第一行是 header，只取 `session.title`；之后每一行先按前缀判断，三条消息事件
 * 才 JSON.parse，其余生命周期行直接跳过。空行不计坏行，解析失败的非空行计入
 * `skippedLines` 并继续。文件读不了时丢弃已读条目，返回只带 `error` 的结果。
 * @param file - 会话 JSONL 文件。
 * @returns 标题、条目与坏行计数（或读取错误）。
 */
async function scanSession(file: string): Promise<ScannedSession> {
  const entries: ScannedEntry[] = []
  let title: string | undefined
  let skippedLines = 0
  let lineIndex = 0
  const reader = createInterface({
    input: createReadStream(file, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  })
  try {
    for await (const line of reader) {
      const isHeader = lineIndex === 0
      lineIndex += 1
      if (line.trim().length === 0) continue
      if (!isHeader && skippableEventLine(line)) continue
      let event: StoredEvent
      try {
        event = JSON.parse(line) as StoredEvent
      } catch {
        // 坏 header 也按坏行计一次；事件行继续尝试。
        skippedLines += 1
        continue
      }
      if (isHeader) {
        const header = event as { session?: { title?: unknown } }
        if (typeof header.session?.title === 'string' && header.session.title.trim() !== '') {
          title = header.session.title
        }
        continue
      }
      if (typeof event.type !== 'string' || typeof event.seq !== 'number') continue
      const data = event.data as { content?: unknown } | undefined
      if (data === undefined || typeof data.content !== 'string') continue
      const type = messageType(event.type)
      if (type === undefined) continue
      entries.push({ seq: event.seq, type, text: data.content })
    }
  } catch (error) {
    return Object.freeze({
      entries: Object.freeze([]),
      skippedLines: 0,
      error: `cannot read session file: ${error instanceof Error ? error.message : String(error)}`,
    })
  }
  return Object.freeze({
    ...(title === undefined ? {} : { title }),
    entries: Object.freeze(entries),
    skippedLines,
  })
}

/**
 * 搜索一个 home 下的全部会话。
 *
 * 会话按文件修改时间从新到旧；每个会话内标题命中排在事件命中之前，事件按
 * seq 升序。`limit` 是跨会话总命中上限，达到后停止扫描（后面的文件不再读）。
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
  const dir = join(resolve(home), 'sessions')
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze([])
    throw error
  }
  // 只做元数据扫描：排序与早停需要 mtime；正文由扫描器按需逐行读。
  const sessions: Array<{ id: string; updatedAt: number }> = []
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue
    const id = name.slice(0, -'.jsonl'.length)
    try {
      const info = await stat(join(dir, name))
      sessions.push({ id, updatedAt: info.mtimeMs })
    } catch {
      // 扫描期间被删除：跳过这一条即可。
    }
  }
  sessions.sort((left, right) => right.updatedAt - left.updatedAt)
  const results: SessionSearchResult[] = []
  let total = 0
  for (const session of sessions) {
    if (total >= limit) break
    const scanned = await scanSession(join(dir, `${session.id}.jsonl`))
    if (scanned.error !== undefined) {
      results.push({
        sessionId: session.id,
        matches: [],
        updatedAt: session.updatedAt,
        error: scanned.error,
      })
      continue
    }
    const title = scanned.title
    const sessionMatches: SessionSearchMatch[] = []
    const skippedLines = scanned.skippedLines
    if (title !== undefined && matches(title) && sessionMatches.length < perSession) {
      sessionMatches.push({ seq: -1, type: 'title', snippet: snippetOf(title, query, regex, snippetLength) })
    }
    for (const entry of scanned.entries) {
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
