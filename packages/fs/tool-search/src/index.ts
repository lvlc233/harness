/**
 * 文件检索工具：find_files 按 glob 找路径，search_text 按正则找内容。
 *
 * 两者都限制在一个工作目录内，跳过 `.git`、`node_modules`、`.harness`，
 * 不跟随符号链接；结果与扫描量都有上限。
 *
 * @module @new-harness/tool-search
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import type { Context } from 'cordis'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** `mountSearchTools()` 的选项。 */
export interface SearchToolOptions {
  /** 工作目录；所有结果都相对它。 */
  readonly cwd: string
  /** 默认结果上限；默认 100。 */
  readonly maxResults?: number
  /** 单个文件读取上限；默认 512 KiB。 */
  readonly maxFileBytes?: number
  /** 递归深度上限；默认 12。 */
  readonly maxDepth?: number
}

/** 默认结果上限。 */
const DEFAULT_MAX_RESULTS = 100

/** 默认单文件上限。 */
const DEFAULT_MAX_FILE_BYTES = 512 * 1024

/** 默认深度上限。 */
const DEFAULT_MAX_DEPTH = 12

/** 跳过的目录名。 */
const SKIP = new Set(['.git', 'node_modules', '.harness'])

/** 扫描时的状态。 */
interface WalkState {
  readonly root: string
  readonly maxDepth: number
  files: number
}

/**
 * 把 glob 转成正则。
 * @param pattern - 支持 `*`、`**`、`?` 的模式。
 * @returns 匹配相对路径的正则。
 */
function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/')
  let source = ''
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index]!
    if (char === '*') {
      if (normalized[index + 1] === '*') {
        source += '.*'
        index += 1
      } else {
        source += '[^/]*'
      }
    } else if (char === '?') {
      source += '[^/]'
    } else if ('\\^$+.()|{}[]'.includes(char)) {
      source += `\\${char}`
    } else {
      source += char
    }
  }
  return new RegExp(`^${source}$`)
}

/**
 * 遍历工作目录下的普通文件。
 * @param state - 扫描状态。
 * @param dir - 当前目录。
 * @param depth - 当前深度。
 * @returns 相对路径数组。
 */
async function collect(state: WalkState, dir: string, depth: number): Promise<string[]> {
  if (depth > state.maxDepth) return []
  const entries = await readdir(dir, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP.has(entry.name)) continue
      files.push(...await collect(state, full, depth + 1))
      continue
    }
    if (!entry.isFile()) continue
    state.files += 1
    files.push(relative(state.root, full).split(sep).join('/'))
  }
  return files
}

/**
 * 从输入里取必填字符串。
 * @param input - 模型给的值。
 * @param key - 字段名。
 * @returns 字符串。
 */
function requireString(input: unknown, key: string): string {
  if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
  const value = (input as Record<string, unknown>)[key]
  if (typeof value !== 'string' || value.length === 0) throw new Error(`"${key}" must be a non-empty string`)
  return value
}

/**
 * 读取文本文件；二进制或过大时返回 undefined。
 * @param file - 绝对路径。
 * @param maxBytes - 大小上限。
 * @returns 文本。
 */
async function readText(file: string, maxBytes: number): Promise<string | undefined> {
  const info = await stat(file)
  if (!info.isFile() || info.size > maxBytes) return undefined
  const buffer = await readFile(file)
  if (buffer.includes(0)) return undefined
  return buffer.toString('utf8')
}

/**
 * 挂载检索工具。
 * @param ctx - 拥有 tools 服务的 context。
 * @param options - 工作目录与上限。
 * @returns 移除这些工具的 disposer。
 */
export function mountSearchTools(ctx: Context, options: SearchToolOptions): () => void {
  const root = resolve(options.cwd)
  const maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH
  const disposers: Array<() => void> = []

  const findTool: ToolDefinition = {
    name: 'find_files',
    description: 'Find files by glob pattern under the working directory (supports *, **, ?).',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern; a pattern without "/" matches basenames.' },
        maxResults: { type: 'number', description: 'Optional result cap.' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      const pattern = requireString(input, 'pattern')
      const matcher = globToRegExp(pattern)
      const byPath = pattern.includes('/')
      const requested = (input as Record<string, unknown>).maxResults
      const limit = typeof requested === 'number' && Number.isInteger(requested) && requested > 0
        ? Math.min(requested, maxResults)
        : maxResults
      const state: WalkState = { root, maxDepth, files: 0 }
      const files = await collect(state, root, 0)
      const matched = files
        .filter((file) => matcher.test(byPath ? file : file.slice(file.lastIndexOf('/') + 1)))
        .sort()
      const shown = matched.slice(0, limit)
      const suffix = matched.length > shown.length ? `\n[+${matched.length - shown.length} more]` : ''
      return { content: shown.length === 0 ? '(no matches)' : shown.join('\n') + suffix }
    },
  }

  const searchTool: ToolDefinition = {
    name: 'search_text',
    description: 'Search file contents with a regular expression under the working directory.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'JavaScript regular expression.' },
        include: { type: 'string', description: 'Optional glob to restrict file paths.' },
        maxResults: { type: 'number', description: 'Optional match cap.' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      const pattern = requireString(input, 'pattern')
      let matcher: RegExp
      try {
        matcher = new RegExp(pattern)
      } catch (error) {
        throw new Error(`invalid regular expression: ${error instanceof Error ? error.message : String(error)}`)
      }
      const value = input as Record<string, unknown>
      const include = typeof value.include === 'string' && value.include.length > 0 ? value.include : undefined
      const includeMatcher = include === undefined ? undefined : globToRegExp(include)
      const includeByPath = include !== undefined && include.includes('/')
      const requested = value.maxResults
      const limit = typeof requested === 'number' && Number.isInteger(requested) && requested > 0
        ? Math.min(requested, maxResults)
        : maxResults
      const state: WalkState = { root, maxDepth, files: 0 }
      const files = await collect(state, root, 0)
      const hits: string[] = []
      for (const file of files.sort()) {
        if (includeMatcher !== undefined) {
          const target = includeByPath ? file : file.slice(file.lastIndexOf('/') + 1)
          if (!includeMatcher.test(target)) continue
        }
        if (hits.length >= limit) break
        const text = await readText(join(root, file), maxFileBytes)
        if (text === undefined) continue
        const lines = text.split('\n')
        for (let index = 0; index < lines.length && hits.length < limit; index += 1) {
          if (!matcher.test(lines[index]!)) continue
          const line = lines[index]!.trim()
          const display = line.length > 200 ? `${line.slice(0, 200)}…` : line
          hits.push(`${file}:${index + 1}: ${display}`)
        }
      }
      return { content: hits.length === 0 ? '(no matches)' : hits.join('\n') }
    },
  }

  disposers.push(ctx.tools.declare(findTool))
  disposers.push(ctx.tools.declare(searchTool))
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
