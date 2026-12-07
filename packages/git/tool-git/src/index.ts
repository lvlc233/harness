/**
 * 只读 git 工具：状态、diff、log。
 *
 * 直接 `execFile('git', ...)`，不经过 shell，也不需要审批；路径参数限制在
 * 工作目录内。命令超时与输出大小都有上限，非零退出作为 isError 返回。
 *
 * @module @new-harness/tool-git
 */

import { execFile } from 'node:child_process'
import { resolve, sep } from 'node:path'
import type { Context } from 'cordis'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** `mountGitTools()` 的选项。 */
export interface GitToolOptions {
  /** 工作目录。 */
  readonly cwd: string
  /** 单次命令超时；默认 20 秒。 */
  readonly timeoutMs?: number
  /** 输出上限；默认 128 KiB。 */
  readonly maxOutputBytes?: number
}

/** 默认超时。 */
const DEFAULT_TIMEOUT_MS = 20_000

/** 默认输出上限。 */
const DEFAULT_MAX_OUTPUT_BYTES = 128 * 1024

/**
 * 执行 git 并收集输出。
 * @param args - git 参数。
 * @param cwd - 工作目录。
 * @param timeoutMs - 超时。
 * @returns 退出码与合并输出。
 */
function git(args: readonly string[], cwd: string, timeoutMs: number): Promise<{ code: number; output: string }> {
  return new Promise((resolvePromise, reject) => {
    execFile('git', [...args], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        reject(new Error('git is not installed'))
        return
      }
      if (error === null) {
        resolvePromise({ code: 0, output: `${stdout}${stderr}` })
        return
      }
      if (typeof error.code === 'number') {
        resolvePromise({ code: error.code, output: `${stdout}${stderr}` })
        return
      }
      // 超时与 maxBuffer 溢出没有数字退出码；不能猜成 0，否则会把半截输出
      // 当成成功交给调用方。
      reject(error)
    })
  })
}

/**
 * 把一个路径参数限制在工作目录内。
 * @param cwd - 工作目录。
 * @param path - 模型给的路径。
 * @returns 规范化后的路径。
 */
function inside(cwd: string, path: string): string {
  const root = resolve(cwd)
  const target = resolve(root, path)
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error(`path "${path}" escapes the working directory`)
  }
  return target
}

/**
 * 挂载 git 工具。
 * @param ctx - 拥有 tools 服务的 context。
 * @param options - 工作目录与限制。
 * @returns 移除这些工具的 disposer。
 */
export function mountGitTools(ctx: Context, options: GitToolOptions): () => void {
  const cwd = resolve(options.cwd)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  const disposers: Array<() => void> = []

  const run = async (args: readonly string[]): Promise<ToolResult> => {
    const result = await git(args, cwd, timeoutMs)
    let output = result.output
    const truncated = Buffer.byteLength(output, 'utf8') > maxOutputBytes
    if (truncated) output = Buffer.from(output, 'utf8').subarray(0, maxOutputBytes).toString('utf8')
    const header = `exit ${result.code}${truncated ? ' [truncated]' : ''}`
    return {
      content: `${header}\n${output.trimEnd().length === 0 ? '(no output)' : output.trimEnd()}`,
      isError: result.code !== 0,
    }
  }

  const statusTool: ToolDefinition = {
    name: 'git_status',
    description: 'Show git status (short form with branch).',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async (): Promise<ToolResult> => await run(['status', '--short', '--branch']),
  }

  const diffTool: ToolDefinition = {
    name: 'git_diff',
    description: 'Show the working tree or staged diff, optionally for one path.',
    parameters: {
      type: 'object',
      properties: {
        staged: { type: 'boolean', description: 'Show the staged diff.' },
        path: { type: 'string', description: 'Optional path relative to the working directory.' },
      },
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      const value = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {}
      const args = ['diff']
      if (value.staged === true) args.push('--cached')
      if (value.path !== undefined) {
        if (typeof value.path !== 'string' || value.path.length === 0) {
          throw new Error('"path" must be a non-empty string')
        }
        inside(cwd, value.path)
        args.push('--', value.path)
      }
      return await run(args)
    },
  }

  const logTool: ToolDefinition = {
    name: 'git_log',
    description: 'Show recent commits in oneline form.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Number of commits; default 10, max 50.' },
      },
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      const value = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {}
      const limit = typeof value.limit === 'number' && Number.isInteger(value.limit) && value.limit > 0
        ? Math.min(value.limit, 50)
        : 10
      return await run(['log', '--oneline', '-n', String(limit)])
    },
  }

  for (const tool of [statusTool, diffTool, logTool]) disposers.push(ctx.tools.declare(tool))
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
