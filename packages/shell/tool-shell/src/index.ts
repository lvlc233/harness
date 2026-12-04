/**
 * shell 工具：在工作目录里执行一条命令。
 *
 * 工具只做审批、参数限制与结果格式化；真正执行在 `ctx.shell`。审批是
 * consumer 的安全边界：`approve` 返回 false 时不调用 provider；既没有 `approve`、
 * 也没有 `ctx.approval` 时按拒绝处理（未配置不等于允许）。输出有上限，
 * 超时与取消由 provider 处理。非零退出码作为 `isError` 返回，但输出仍交给模型。
 *
 * @module @new-harness/tool-shell
 */

import type { Context } from 'cordis'
import { ShellService } from '@new-harness/shell'
import type { ApprovalService } from '@new-harness/approval'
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
  /** 审批函数；缺省回落到 `ctx.approval`，两者都没有时拒绝执行。 */
  readonly approve?: ShellApprover
  /** 默认超时；默认 120 秒。 */
  readonly timeoutMs?: number
  /** 输出上限字节数；默认 64 KiB。 */
  readonly maxOutputBytes?: number
  /** 显式 provider；缺省使用 `ctx.shell`。 */
  readonly shell?: ShellService
  /** 显式 approval；缺省使用 `ctx.approval`。 */
  readonly approval?: ApprovalService
}

/** 默认超时：120 秒。 */
const DEFAULT_TIMEOUT_MS = 120_000

/** 默认输出上限：64 KiB。 */
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024

/**
 * 挂载 `run_command` 工具。
 * @param ctx - 拥有 tools 服务与 shell service 的 context。
 * @param options - 工作目录、审批与限制。
 * @returns 移除该工具的 disposer。
 */
export function mountShellTool(ctx: Context, options: ShellToolOptions): () => void {
  const cwd = options.cwd
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  const provider = options.shell ?? ctx.shell
  const approval = options.approval ?? ctx.approval
  if (provider === undefined) {
    throw new Error('mountShellTool requires a shell provider; mount @new-harness/shell-local or pass options.shell')
  }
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
      let missingProvider = false
      try {
        await previous.catch(() => {})
        const scoped = context.agent?.scopedApproval
        if (options.approve !== undefined) {
          allowed = await options.approve({ command, cwd })
        } else if (scoped !== undefined) {
          allowed = await scoped.decide({ kind: 'command', command, cwd, tool: 'run_command' })
        } else if (approval === undefined) {
          // 没有审批可问时默认拒绝：放行等于把「未配置」当成「允许」。
          missingProvider = true
        } else {
          allowed = await approval.decide({ kind: 'command', command, cwd, tool: 'run_command' })
        }
      } finally {
        release()
      }
      if (missingProvider) {
        return {
          content: `command rejected: ${command}\nno approval provider mounted; pass options.approve or --yes`,
          isError: true,
        }
      }
      if (!allowed) {
        return { content: `command rejected: ${command}`, isError: true }
      }

      const result = await provider.run({
        command,
        cwd,
        timeoutMs: limit,
        maxOutputBytes,
        signal: context.signal,
        ...(context.agent === undefined ? {} : { agent: context.agent }),
      })
      const notes: string[] = []
      if (result.timedOut) notes.push('timed out')
      if (result.truncated) notes.push('truncated')
      const header = `exit ${result.exitCode ?? 'null'}${result.signal === null ? '' : ` (${result.signal})`}${notes.length === 0 ? '' : ` [${notes.join(', ')}]`}`
      const body = result.output.trimEnd()
      return {
        content: `${header}\n${body.length === 0 ? '(no output)' : body}`,
        isError: result.exitCode !== 0 || result.timedOut,
      }
    },
  }

  return ctx.tools.declare(tool)
}
