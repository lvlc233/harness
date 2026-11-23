/**
 * 长期记忆：把笔记追加到 `<home>/memory.jsonl`，提供添加/搜索/列出工具。
 *
 * 一行一条 JSON；读取时跳过坏行。搜索是字面匹配，不做向量或模型排序。
 *
 * @module @new-harness/memory
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from 'cordis'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** 一条记忆。 */
export interface MemoryEntry {
  /** 写入时间（epoch 毫秒）。 */
  readonly at: number
  /** 内容。 */
  readonly text: string
  /** 可选标签。 */
  readonly tags?: readonly string[]
}

/** `addMemory()` 的选项。 */
export interface AddMemoryOptions {
  /** 标签。 */
  readonly tags?: readonly string[]
  /** 时间来源；测试用。 */
  readonly now?: () => number
}

/**
 * 记忆文件路径。
 * @param home - harness home。
 * @returns 绝对路径。
 */
export function memoryFile(home: string): string {
  return join(home, 'memory.jsonl')
}

/**
 * 追加一条记忆。
 * @param home - harness home。
 * @param text - 内容。
 * @param options - 标签与时间来源。
 * @returns 写入的条目。
 */
export async function addMemory(home: string, text: string, options: AddMemoryOptions = {}): Promise<MemoryEntry> {
  if (typeof text !== 'string' || text.trim().length === 0) throw new Error('memory text must be non-empty')
  const entry: MemoryEntry = Object.freeze({
    at: (options.now ?? Date.now)(),
    text: text.trim(),
    ...(options.tags === undefined || options.tags.length === 0 ? {} : { tags: [...options.tags] }),
  })
  await mkdir(home, { recursive: true })
  await appendFile(memoryFile(home), JSON.stringify(entry) + '\n', 'utf8')
  return entry
}

/**
 * 读取全部记忆。
 * @param home - harness home。
 * @returns 条目；文件不存在时为空。
 */
export async function loadMemory(home: string): Promise<readonly MemoryEntry[]> {
  let text: string
  try {
    text = await readFile(memoryFile(home), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze([])
    throw error
  }
  const entries: MemoryEntry[] = []
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    try {
      const value = JSON.parse(line) as MemoryEntry
      if (typeof value.at === 'number' && typeof value.text === 'string') entries.push(value)
    } catch {
      // 跳过损坏行。
    }
  }
  return Object.freeze(entries)
}

/**
 * 按字面搜索记忆。
 * @param home - harness home。
 * @param query - 查询文本。
 * @returns 匹配条目，新的在前。
 */
export async function searchMemory(home: string, query: string): Promise<readonly MemoryEntry[]> {
  const needle = query.trim().toLowerCase()
  if (needle.length === 0) return Object.freeze([])
  const entries = await loadMemory(home)
  return Object.freeze(entries.filter((entry) => (
    entry.text.toLowerCase().includes(needle)
    || (entry.tags ?? []).some((tag) => tag.toLowerCase().includes(needle))
  )).reverse())
}

/**
 * 挂载记忆工具。
 * @param ctx - 拥有 tools 服务的 context。
 * @param options - home 与时间来源。
 * @returns 移除这些工具的 disposer。
 */
export function mountMemoryTools(
  ctx: Context,
  options: { home: string; now?: () => number },
): () => void {
  const disposers: Array<() => void> = []
  const format = (entries: readonly MemoryEntry[]): string => (
    entries.length === 0
      ? '(empty)'
      : entries.map((entry) => {
        const tags = entry.tags === undefined || entry.tags.length === 0 ? '' : ` [${entry.tags.join(', ')}]`
        return `${new Date(entry.at).toISOString()}${tags} ${entry.text}`
      }).join('\n')
  )

  const addTool: ToolDefinition = {
    name: 'memory_add',
    description: 'Append a durable note to the harness memory.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Note content.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const value = input as Record<string, unknown>
      if (typeof value.text !== 'string' || value.text.trim().length === 0) {
        throw new Error('"text" must be a non-empty string')
      }
      const tags = Array.isArray(value.tags) ? value.tags : []
      if (tags.some((tag) => typeof tag !== 'string' || tag.trim().length === 0)) {
        throw new Error('"tags" must contain non-empty strings')
      }
      const entry = await addMemory(options.home, value.text, {
        ...(tags.length === 0 ? {} : { tags: tags as string[] }),
        ...(options.now === undefined ? {} : { now: options.now }),
      })
      return { content: `remembered: ${entry.text}` }
    },
  }

  const searchTool: ToolDefinition = {
    name: 'memory_search',
    description: 'Search durable notes by literal text or tag.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text or tag to find.' },
        limit: { type: 'number', description: 'Maximum entries; default 20.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const value = input as Record<string, unknown>
      if (typeof value.query !== 'string' || value.query.trim().length === 0) {
        throw new Error('"query" must be a non-empty string')
      }
      const limit = typeof value.limit === 'number' && Number.isInteger(value.limit) && value.limit > 0
        ? Math.min(value.limit, 50)
        : 20
      return { content: format((await searchMemory(options.home, value.query)).slice(0, limit)) }
    },
  }

  const listTool: ToolDefinition = {
    name: 'memory_list',
    description: 'List durable notes, newest first.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async (): Promise<ToolResult> => {
      const entries = [...await loadMemory(options.home)].reverse().slice(0, 50)
      return { content: format(entries) }
    },
  }

  for (const tool of [addTool, searchTool, listTool]) disposers.push(ctx.tools.declare(tool))
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
