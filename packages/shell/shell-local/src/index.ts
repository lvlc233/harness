/**
 * 本地 shell provider：通过 `ctx.subprocess` 启动命令并聚合输出。
 *
 * 合并 stdout/stderr，超时与取消都会 kill；输出按字节上限截断。spawn 前必须
 * 过 `ctx.sandbox`（per-agent scopedSandbox 优先）：没有 sandbox provider 时
 * 返回 exit 126 而不是不检查就执行。审批仍属于 consumer。
 *
 * @module @new-harness/shell-local
 */

import { resolve } from 'node:path'
import type { Context } from 'cordis'
import { ShellService } from '@new-harness/shell'
import type { ShellRequest, ShellResult } from '@new-harness/shell'
import type { SandboxService } from '@new-harness/sandbox'
import type { SubprocessService } from '@new-harness/subprocess'

/** `LocalShellProvider` 的选项。 */
export interface LocalShellOptions {
  /** 默认执行目录。 */
  readonly cwd: string
  /** 默认超时；默认 120 秒。 */
  readonly timeoutMs?: number
  /** 默认输出上限；默认 64 KiB。 */
  readonly maxOutputBytes?: number
  /** 显式 sandbox；缺省使用 `ctx.sandbox`。 */
  readonly sandbox?: SandboxService
  /** 显式 subprocess；缺省使用 `ctx.subprocess`。 */
  readonly subprocess?: SubprocessService
}

/** 默认超时。 */
const DEFAULT_TIMEOUT_MS = 120_000

/** 默认输出上限。 */
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024

/**
 * 把 sandbox 拒绝格式化成命令输出。
 * @param error - 拒绝原因。
 * @returns 输出文本。
 */
function sandboxDeniedMessage(error: unknown): string {
  return `sandbox denied: ${error instanceof Error ? error.message : String(error)}`
}

/** 本地 shell provider。 */
export class LocalShellProvider extends ShellService {
  private readonly root: string
  private readonly timeoutMs: number
  private readonly maxOutputBytes: number
  private readonly sandbox: SandboxService | undefined
  private readonly subprocess: SubprocessService | undefined

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param options - 默认目录与限制。
   */
  constructor(ctx: Context, options: LocalShellOptions) {
    super(ctx)
    this.root = resolve(options.cwd)
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
    this.sandbox = options.sandbox
    this.subprocess = options.subprocess
  }

  /**
   * 执行命令。
   * @param request - 命令与限制。
   * @returns 结果。
   */
  async run(request: ShellRequest): Promise<ShellResult> {
    if (typeof request.command !== 'string' || request.command.trim().length === 0) {
      throw new Error('command must be a non-empty string')
    }
    const cwd = request.cwd === undefined ? this.root : resolve(request.cwd)
    const timeoutMs = Math.min(request.timeoutMs ?? this.timeoutMs, this.timeoutMs)
    const maxOutputBytes = Math.min(request.maxOutputBytes ?? this.maxOutputBytes, this.maxOutputBytes)
    const sandbox = request.agent?.scopedSandbox ?? this.sandbox ?? this.ctx.sandbox
    // 没有可问的 sandbox 就不执行：未配置不等于「不需要检查」。
    if (sandbox === undefined) {
      return {
        exitCode: 126,
        signal: null,
        output: 'sandbox unavailable: no sandbox provider mounted; command not run',
        truncated: false,
        timedOut: false,
      }
    }
    let command = request.command
    let execCwd = cwd
    try {
      const prepared = await sandbox.prepare({ command, cwd })
      command = prepared.command
      execCwd = prepared.cwd
    } catch (error) {
      return {
        exitCode: 126,
        signal: null,
        output: sandboxDeniedMessage(error),
        truncated: false,
        timedOut: false,
      }
    }
    return await new Promise<ShellResult>((resolvePromise) => {
      const subprocess = request.agent?.scopedSubprocess ?? this.subprocess ?? this.ctx.subprocess
      if (subprocess === undefined) {
        resolvePromise({
          exitCode: null,
          signal: null,
          output: 'shell provider requires a subprocess provider',
          truncated: false,
          timedOut: false,
        })
        return
      }
      const handle = subprocess.spawn({ command, cwd: execCwd, shell: true })
      let output = ''
      let truncated = false
      let timedOut = false
      let settled = false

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
      const finish = (exitCode: number | null, signal: NodeJS.Signals | null, extra = ''): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        request.signal?.removeEventListener('abort', onAbort)
        resolvePromise({
          exitCode,
          signal,
          output: `${output}${extra}`,
          truncated,
          timedOut,
        })
      }
      const onAbort = (): void => {
        handle.kill()
      }
      const timer = setTimeout(() => {
        timedOut = true
        handle.kill()
      }, timeoutMs)
      request.signal?.addEventListener('abort', onAbort, { once: true })
      handle.stdout.on('data', append)
      handle.stderr.on('data', append)
      void handle.exited.then((exit) => finish(exit.code, exit.signal, exit.error ?? ''))
    })
  }
}
