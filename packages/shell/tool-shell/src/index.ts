/**
 * shell 工具：在工作目录里执行一条命令。
 *
 * 审批是唯一的安全边界：`approve` 返回 false 时不执行。输出有上限，超时与
 * 取消都会杀掉子进程。非零退出码作为 `isError` 返回，但输出仍交给模型。
 *
 * @module @new-harness/tool-shell
 */

import { spawn } from 'node:child_process'
import type { Context } from 'cordis'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** 一次命令执行的审批请求。 */
export interface ShellApprovalRequest {
  /** 要执行的命令原文。 */
  readonly command: string
  /** 执行目录。 */
  readonly cwd: string
}

/** 审批函数；返回 true 才执行。 */
export type ShellApprover = (request: ShellApprovalRequest) => boolean | Promise<boolean>

/** `mountShellTool()` 的选项。 */
export interface ShellToolOptions {
  /** 执行目录。 */
  readonly cwd: string
  /** 审批函数；缺省直接放行。 */
  readonly approve?: ShellApprover
  /** 默认超时；默认 120 秒。 */
  readonly timeoutMs?: number
  /** 输出上限字节数；默认 64 KiB。 */
  readonly maxOutputBytes?: number
}

/** 默认超时：120 秒。 */
const DEFAULT_TIMEOUT_MS = 120_000

/** 默认输出上限：64 KiB。 */
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024

/**
 * 执行一条命令并收集输出。
 * @param command - 命令原文。
 * @param cwd - 工作目录。
 * @param timeoutMs - 超时。
 * @param maxOutputBytes - 输出上限。
 * @param signal - 取消信号。
 * @returns 退出码、信号、输出与截断/超时标记。
 */
async function run(
  command: string,
  cwd: string,
  timeoutMs: number,
  maxOutputBytes: number,
  signal: AbortSignal,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string; truncated: boolean; timedOut: boolean }> {
  return await new Promise((resolve) => {
    const child = spawn(command, { cwd, shell: true, windowsHide: true })
    let output = ''
    let truncated = false
    let timedOut = false

    const append = (chunk: Buffer): void => {
      if (truncated) return
      const remaining = maxOutputBytes - Buffer.byteLength(output, 'utf8')
      if (chunk.length > remaining) {
        output += chunk.subarray(0, Math.max(0, remaining)).toString('utf8')
        truncated = true
        return
      }
      output += chunk.toString('utf8')
    }

    child.stdout.on('data', append)
    child.stderr.on('data', append)
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    const onAbort = (): void => {
      child.kill()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    child.on('close', (code, childSignal) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve({ code, signal: childSignal, output, truncated, timedOut })
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve({ code: null, signal: null, output: `${output}${error.message}`, truncated, timedOut })
    })
  })
}

/**
 * 挂载 `run_command` 工具。
 * @param ctx - 拥有 tools 服务的 context。
 * @param options - 工作目录、审批与限制。
 * @returns 移除该工具的 disposer。
 */
export function mountShellTool(ctx: Context, options: ShellToolOptions): () => void {
  const cwd = options.cwd
  const approve = options.approve ?? (() => true)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  let chain: Promise<unknown> = Promise.resolve()

  const tool: ToolDefinition = {
    name: 'run_command',
    description: 'Run a shell command in the working directory and return its combined output.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command line to execute.' },
        timeoutMs: { type: 'number', description: 'Optional timeout in milliseconds.' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    execute: async (input, context): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const value = input as Record<string, unknown>
      if (typeof value.command !== 'string' || value.command.trim().length === 0) {
        throw new Error('"command" must be a non-empty string')
      }
      const command = value.command.trim()
      const requestedTimeout = value.timeoutMs
      const limit = typeof requestedTimeout === 'number' && Number.isFinite(requestedTimeout) && requestedTimeout > 0
        ? Math.min(requestedTimeout, timeoutMs)
        : timeoutMs

      // 审批串行，避免并行工具调用同时抢终端。
      const previous = chain
      let release!: () => void
      chain = new Promise<void>((resolve) => { release = resolve })
      let allowed = false
      try {
        await previous.catch(() => {})
        allowed = await approve({ command, cwd })
      } finally {
        release()
      }
      if (!allowed) {
        return { content: `command rejected: ${command}`, isError: true }
      }

      const result = await run(command, cwd, limit, maxOutputBytes, context.signal)
      const notes: string[] = []
      if (result.timedOut) notes.push('timed out')
      if (result.truncated) notes.push('truncated')
      const header = `exit ${result.code ?? 'null'}${result.signal === null ? '' : ` (${result.signal})`}${notes.length === 0 ? '' : ` [${notes.join(', ')}]`}`
      const body = result.output.trimEnd()
      return {
        content: `${header}\n${body.length === 0 ? '(no output)' : body}`,
        isError: result.code !== 0 || result.timedOut,
      }
    },
  }

  return ctx.tools.declare(tool)
}
