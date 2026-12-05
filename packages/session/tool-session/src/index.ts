/**
 * 会话工具：让 agent 列出、搜索已保存的会话。
 *
 * 只读文件，不恢复会话、不切换当前会话。结果有上限，避免把整个历史塞进上下文。
 *
 * @module @new-harness/tool-session
 */

import type { Context } from 'cordis'
import { listSessions } from '@new-harness/session-persistence-jsonl'
import { searchSessions } from '@new-harness/session-query'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** `mountSessionTools()` 的选项。 */
export interface SessionToolOptions {
  /** harness home。 */
  readonly home: string
  /** 默认返回条数；默认 20。 */
  readonly defaultLimit?: number
}

/**
 * 挂载会话工具。
 * @param ctx - 拥有 tools 服务的 context。
 * @param options - home 与默认上限。
 * @returns 移除这些工具的 disposer。
 */
export function mountSessionTools(ctx: Context, options: SessionToolOptions): () => void {
  const defaultLimit = options.defaultLimit ?? 20
  const disposers: Array<() => void> = []

  const limitOf = (value: unknown): number => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) return defaultLimit
    return Math.min(value, 50)
  }

  const searchTool: ToolDefinition = {
    name: 'session_search',
    description: 'Search saved sessions for text and return matching snippets.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Literal text to find; regular expressions are not used.' },
        limit: { type: 'number', description: 'Maximum matching snippets; default 20, max 50.' },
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
      const results = await searchSessions(options.home, value.query, { limit: limitOf(value.limit) })
      if (results.length === 0) return { content: '(no matching sessions)' }
      const lines: string[] = []
      for (const result of results) {
        const label = result.title === undefined ? result.sessionId : `${result.sessionId}  ${result.title}`
        const time = result.updatedAt === undefined ? '' : `  ${new Date(result.updatedAt).toISOString()}`
        if (result.error !== undefined) {
          lines.push(`${label}${time}  error=${result.error}`)
          continue
        }
        for (const match of result.matches) {
          lines.push(`${label}${time}  ${match.type}:${match.seq}\n  ${match.snippet.replace(/\s+/g, ' ').trim()}`)
        }
        if (result.skippedLines !== undefined) {
          lines.push(`${label}${time}  skipped ${result.skippedLines} malformed line(s)`)
        }
      }
      return { content: lines.join('\n') }
    },
  }

  const listTool: ToolDefinition = {
    name: 'session_list',
    description: 'List saved sessions, most recent first.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum sessions; default 20, max 50.' },
      },
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      const value = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {}
      const sessions = (await listSessions(options.home)).slice(0, limitOf(value.limit))
      if (sessions.length === 0) return { content: '(no saved sessions)' }
      return {
        content: sessions.map((session) => {
          const time = new Date(session.updatedAt).toISOString()
          const label = session.title ?? session.preview ?? '(no preview)'
          return `${session.id}  ${time}  ${label}`
        }).join('\n'),
      }
    },
  }

  for (const tool of [searchTool, listTool]) disposers.push(ctx.tools.declare(tool))
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
