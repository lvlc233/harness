/**
 * 文件工具：read_file、write_file、list_dir。
 *
 * 所有相对路径都相对同一个 working directory 解析；`..` 或绝对路径逃出
 * 这个目录时直接拒绝。工具只返回文本，错误交给 tools 注册表转成 isError。
 *
 * @module @new-harness/tool-fs
 */

import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, relative, resolve, sep } from 'node:path'
import type { Context } from 'cordis'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** `mountFsTools()` 的选项。 */
export interface FsToolOptions {
  /** 工作目录；所有路径都限制在它下面。 */
  readonly cwd: string
  /** read_file 允许的最大字节数；默认 1 MiB。 */
  readonly maxFileBytes?: number
}

/** 1 MiB。 */
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024

/**
 * 把一个输入路径解析到工作目录内。
 * @param cwd - 工作目录。
 * @param input - 模型给的路径。
 * @returns 绝对路径。
 */
function inside(cwd: string, input: string): string {
  const root = resolve(cwd)
  const target = resolve(root, input)
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error(`path "${input}" escapes the working directory`)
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
 * @param ctx - 拥有 tools 服务的 context。
 * @param options - 工作目录与大小限制。
 * @returns 移除这些工具的 disposer。
 */
export function mountFsTools(ctx: Context, options: FsToolOptions): () => void {
  const cwd = resolve(options.cwd)
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const disposers: Array<() => void> = []

  const readTool: ToolDefinition = {
    name: 'read_file',
    description: 'Read a UTF-8 text file under the working directory.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'File path relative to the working directory.' } },
      required: ['path'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      const target = inside(cwd, requireString(input, 'path'))
      const info = await stat(target)
      if (!info.isFile()) throw new Error(`"${display(cwd, target)}" is not a file`)
      if (info.size > maxFileBytes) {
        throw new Error(`"${display(cwd, target)}" is ${info.size} bytes; limit is ${maxFileBytes}`)
      }
      return { content: await readFile(target, 'utf8') }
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
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, content, 'utf8')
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
      const entries = await readdir(target, { withFileTypes: true })
      if (entries.length === 0) return { content: '(empty)' }
      return {
        content: entries
          .sort((left, right) => left.name.localeCompare(right.name))
          .map((entry) => `${entry.name}${entry.isDirectory() ? '/' : ''}`)
          .join('\n'),
      }
    },
  }

  for (const tool of [readTool, writeTool, listTool]) disposers.push(ctx.tools.declare(tool))
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
