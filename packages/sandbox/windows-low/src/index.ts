/**
 * Windows 低完整性 sandbox provider。
 *
 * 构造时用 `icacls` 给工作目录设置 Low Mandatory Level 标签（可选递归），
 * `prepare` 只允许工作目录内的 cwd，并可按子串拒绝命令（与 sandbox-local 同语义，
 * 因为低完整性只限制写、不限制读与网络，命令护栏不能省）。配合低完整性
 * subprocess provider，低完整性进程可以写这个目录，不能写普通中/高完整性文件。
 * 不限制读或网络。
 *
 * 注意：给目录打 L 标签是**持久**的，provider 销毁不会撤销；被打过的工作区此后
 * 任何低完整性进程都能写。
 *
 * @module @new-harness/sandbox-windows-low
 */

import { execFileSync } from 'node:child_process'
import { isAbsolute, relative, resolve } from 'node:path'
import type { Context } from 'cordis'
import { SandboxDeniedError, SandboxService, SandboxUnavailableError } from '@new-harness/sandbox'
import type { SandboxPrepared, SandboxRequest } from '@new-harness/sandbox'

export * from './os.ts'

/** `WindowsLowSandboxProvider` 的选项。 */
export interface WindowsLowSandboxOptions {
  /** 允许写的根目录。 */
  readonly root: string
  /** 命中任一字串的命令被拒绝；语义与 `sandbox-local` 一致。 */
  readonly deny?: readonly string[]
  /** 是否递归设置 Low 完整性标签；默认 true。 */
  readonly labelRoot?: boolean
}

/** Windows 低完整性 sandbox provider。 */
export class WindowsLowSandboxProvider extends SandboxService {
  private readonly root: string
  private readonly deny: readonly string[]

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param options - 根目录、拒绝子串与是否打标签。
   */
  constructor(ctx: Context, options: WindowsLowSandboxOptions) {
    super(ctx)
    if (process.platform !== 'win32') throw new Error('windows-low sandbox provider requires Windows')
    this.root = resolve(options.root)
    this.deny = options.deny ?? []
    if (options.labelRoot !== false) {
      try {
        execFileSync('icacls', [this.root, '/setintegritylevel', '(OI)(CI)L'], { windowsHide: true })
      } catch (error) {
        throw new Error(`failed to label "${this.root}" low integrity: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /**
   * 检查目录在工作目录内，并按子串拒绝命令。
   * @param request - 命令与 cwd。
   * @returns 原命令与规范化 cwd。
   */
  async prepare(request: SandboxRequest): Promise<SandboxPrepared> {
    const access = request.access ?? 'workspace-write'
    if (access === 'danger-full-access') {
      throw new SandboxUnavailableError(
        access,
        'the legacy windows-low backend labels the workspace and runs every command with a low-integrity token; it cannot provide danger-full-access.',
      )
    }
    if (access === 'read-only') {
      throw new SandboxUnavailableError(
        access,
        'the legacy windows-low backend labels the workspace low-integrity at mount time, so it cannot enforce read-only; use the OS provider with access "read-only" instead.',
      )
    }
    const cwd = resolve(request.cwd)
    const rel = relative(this.root, cwd)
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`"${cwd}" is outside the sandbox root "${this.root}"`)
    }
    for (const pattern of this.deny) {
      if (pattern.length > 0 && request.command.includes(pattern)) {
        throw new SandboxDeniedError(`command denied by sandbox: contains "${pattern}"`)
      }
    }
    return { command: request.command, cwd, access: 'workspace-write', enforcement: 'partial' }
  }
}
