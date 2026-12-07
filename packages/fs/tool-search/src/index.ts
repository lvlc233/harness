/**
 * 文件检索工具：find_files 按 glob 找路径，search_text 按正则找内容。
 *
 * 两者都通过 `ctx.fs` 访问文件，不直接读盘；路径限制在工作目录内，跳过
 * `.git`、`node_modules`、`.harness` 与符号链接；结果与扫描量都有上限。
 *
 * @module @new-harness/tool-search
 */

import { join, relative, resolve, sep } from 'node:path'
import type { Context } from 'cordis'
import { FsService } from '@new-harness/fs'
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
  /** 显式 provider；缺省使用 `ctx.fs`。 */
  readonly fs?: FsService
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
  readonly provider: FsService
  files: number
  depthLimited: boolean
}

/**
 * 把 glob 转成正则。
 * @param pattern - glob 通配，支持 `*`、`**`、`?`。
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
  if (depth > state.maxDepth) {
    state.depthLimited = true
    return []
  }
  const entries = await state.provider.list(dir)
  const files: string[] = []
  for (const entry of entries) {
    if (entry.symlink === true) continue
    const full = join(dir, entry.name)
    if (entry.directory) {
      if (SKIP.has(entry.name)) continue
      files.push(...await collect(state, full, depth + 1))
      continue
    }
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
 * @param provider - 文件系统 provider。
 * @param file - 绝对路径。
 * @param maxBytes - 大小上限。
 * @returns 文本。
 */
async function readText(provider: FsService, file: string, maxBytes: number): Promise<string | undefined> {
  const info = await provider.stat(file)
  if (!info.isFile || info.size > maxBytes) return undefined
  const buffer = await provider.read(file, maxBytes)
  if (buffer.includes(0)) return undefined
  return new TextDecoder().decode(buffer)
}

/**
 * 挂载检索工具。
 * @param ctx - 拥有 tools 服务与 fs service 的 context。
 * @param options - 工作目录、上限与可选 provider。
 * @returns 移除这些工具的 disposer。
 */
export function mountSearchTools(ctx: Context, options: SearchToolOptions): () => void {
  const root = resolve(options.cwd)
  const maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH
  const provider = options.fs ?? ctx.fs
  if (provider === undefined) {
    throw new Error('mountSearchTools requires a filesystem provider; mount @new-harness/fs-local or pass options.fs')
  }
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
      const state: WalkState = { root, maxDepth, provider, files: 0, depthLimited: false }
      const files = await collect(state, root, 0)
      const matched = files
        .filter((file) => matcher.test(byPath ? file : file.slice(file.lastIndexOf('/') + 1)))
        .sort()
      const shown = matched.slice(0, limit)
      const notes: string[] = []
      if (matched.length > shown.length) notes.push(`[+${matched.length - shown.length} more]`)
      if (state.depthLimited) notes.push(`[depth limit ${maxDepth} reached; results may be incomplete]`)
      const suffix = notes.length === 0 ? '' : `\n${notes.join('\n')}`
      return { content: shown.length === 0 ? `(no matches)${suffix}` : shown.join('\n') + suffix }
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
      const state: WalkState = { root, maxDepth, provider, files: 0, depthLimited: false }
      const files = await collect(state, root, 0)
      const hits: string[] = []
      for (const file of files.sort()) {
        if (includeMatcher !== undefined) {
          const target = includeByPath ? file : file.slice(file.lastIndexOf('/') + 1)
          if (!includeMatcher.test(target)) continue
        }
        if (hits.length >= limit) break
        const text = await readText(provider, join(root, file), maxFileBytes)
        if (text === undefined) continue
        const lines = text.split('\n')
        for (let index = 0; index < lines.length && hits.length < limit; index += 1) {
          if (!matcher.test(lines[index]!)) continue
          const line = lines[index]!.trim()
          const display = line.length > 200 ? `${line.slice(0, 200)}…` : line
          hits.push(`${file}:${index + 1}: ${display}`)
        }
      }
      const notes: string[] = []
      if (hits.length >= limit) notes.push(`[result limit ${limit} reached; more matches may exist]`)
      if (state.depthLimited) notes.push(`[depth limit ${maxDepth} reached; results may be incomplete]`)
      const suffix = notes.length === 0 ? '' : `\n${notes.join('\n')}`
      return { content: hits.length === 0 ? `(no matches)${suffix}` : hits.join('\n') + suffix }
    },
  }

  disposers.push(ctx.tools.declare(findTool))
  disposers.push(ctx.tools.declare(searchTool))
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
