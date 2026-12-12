/**
 * 文件工具：read_file、write_file、list_dir。
 *
 * 工具只依赖 `ctx.fs` 这组方法，不直接读盘；路径先相对工作目录解析，再交给
 * provider。路径逃出工作目录时在工具层就拒绝。默认 provider 由宿主挂载
 * （`@new-harness/fs-local`），测试可以换成内存实现。
 *
 * @module @new-harness/tool-fs
 */

import { relative, resolve, sep } from 'node:path'
import type { Context } from 'cordis'
import { FsService } from '@new-harness/fs'
import type { FsObservationPolicy } from '@new-harness/fs-observation'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** `mountFsTools()` 的选项。 */
export interface FsToolOptions {
  /** 工作目录；所有路径都限制在它下面。 */
  readonly cwd: string
  /** read_file 允许的最大字节数；默认 1 MiB。 */
  readonly maxFileBytes?: number
  /** 显式 provider；缺省使用 `ctx.fs`。 */
  readonly fs?: FsService
  /** 显式文件观察策略；缺省使用 `ctx.fsObservation`。 */
  readonly observation?: FsObservationPolicy
  /**
   * 工作区之外、仍然允许读的目录（绝对路径）。
   *
   * 附件就落在这里：文件不是图片，模型只能按引用给的路径去读。写仍然只在工作区
   * 内，所以这些根只影响 read_file 与 stat，不影响 write_file / edit_file。
   */
  readonly readRoots?: readonly string[]
}

/** 1 MiB。 */
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024

/**
 * 把一个输入路径解析到工作目录内。
 * @param cwd - 工作目录。
 * @param input - 模型给的路径。
 * @returns 绝对路径。
 */
function inside(cwd: string, input: string, readRoots: readonly string[] = []): string {
  const root = resolve(cwd)
  const target = resolve(root, input)
  if (target !== root && !target.startsWith(root + sep)) {
    const readable = readRoots.some((path) => {
      const readRoot = resolve(path)
      return target === readRoot || target.startsWith(readRoot + sep)
    })
    if (!readable) throw new Error(`path "${input}" escapes the working directory`)
  }
  return target
}

/**
 * 把关掉的绝对路径显示成相对工作目录的形式。
 * @param cwd - 工作目录。
 * @param target - 绝对路径。
 * @returns 相对路径。
 */
function display(cwd: string, target: string): string {
  const rel = relative(resolve(cwd), target)
  return rel === '' ? '.' : rel
}

/**
 * 从工具输入里取一个必填字符串。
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
 * 挂载三个文件工具。
 * @param ctx - 拥有 tools 服务与 fs service 的 context。
 * @param options - 工作目录、大小限制与可选 provider。
 * @returns 移除这些工具的 disposer。
 */
export function mountFsTools(ctx: Context, options: FsToolOptions): () => void {
  const cwd = resolve(options.cwd)
  const readRoots = (options.readRoots ?? []).map((path) => resolve(path))
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const provider = options.fs ?? ctx.fs
  if (provider === undefined) {
    throw new Error('mountFsTools requires a filesystem provider; mount @new-harness/fs-local or pass options.fs')
  }
  const disposers: Array<() => void> = []
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const observation = options.observation ?? ctx.fsObservation

  const readTool: ToolDefinition = {
    name: 'read_file',
    description: 'Read a UTF-8 text file. A relative path resolves under the working directory; a file handed to you by absolute path (an attachment) is read at that path.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'File path relative to the working directory.' } },
      required: ['path'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      const target = inside(cwd, requireString(input, 'path'), readRoots)
      const info = await provider.stat(target)
      if (!info.isFile) throw new Error(`"${display(cwd, target)}" is not a file`)
      const bytes = await provider.read(target, maxFileBytes)
      observation?.recordRead(target, {
        mtimeMs: info.mtimeMs ?? 0,
        size: info.size,
      })
      return { content: decoder.decode(bytes) }
    },
  }

  const writeTool: ToolDefinition = {
    name: 'write_file',
    description: 'Write a UTF-8 text file under the working directory, creating parent directories.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the working directory.' },
        content: { type: 'string', description: 'Full file content.' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      const target = inside(cwd, requireString(input, 'path'))
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const content = (input as Record<string, unknown>).content
      if (typeof content !== 'string') throw new Error('"content" must be a string')
      if (observation !== undefined) {
        let current: { mtimeMs?: number; size: number; isFile: boolean } | undefined
        try {
          current = await provider.stat(target)
        } catch {
          current = undefined
        }
        if (current?.isFile === true) {
          const check = observation.checkWrite(target, {
            mtimeMs: current.mtimeMs ?? 0,
            size: current.size,
          })
          if (check === 'unread') {
            throw new Error(`read "${display(cwd, target)}" before overwriting it`)
          }
          if (check === 'stale') {
            throw new Error(`"${display(cwd, target)}" changed since it was read; read it again before writing`)
          }
        }
      }
      await provider.write(target, encoder.encode(content))
      if (observation !== undefined) {
        try {
          const after = await provider.stat(target)
          observation.recordRead(target, { mtimeMs: after.mtimeMs ?? 0, size: after.size })
        } catch {
          observation.forget(target)
        }
      }
      return { content: `wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${display(cwd, target)}` }
    },
  }

  const listTool: ToolDefinition = {
    name: 'list_dir',
    description: 'List entries under a directory in the working directory.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path relative to the working directory; defaults to ".".' },
      },
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      const raw = typeof input === 'object' && input !== null
        ? (input as Record<string, unknown>).path
        : undefined
      const target = inside(cwd, typeof raw === 'string' && raw.length > 0 ? raw : '.')
      const entries = await provider.list(target)
      if (entries.length === 0) return { content: '(empty)' }
      return {
        content: entries.map((entry) => `${entry.name}${entry.directory ? '/' : ''}`).join('\n'),
      }
    },
  }

  for (const tool of [readTool, writeTool, listTool]) disposers.push(ctx.tools.declare(tool))
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
