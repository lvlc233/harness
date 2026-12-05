/**
 * Windows OS 级 sandbox provider：restricted/low-integrity runner + 工作区 ACL 标签。
 *
 * `workspace-write` 由 runner 给工作区打 Low 完整性标签，再用低完整性令牌启动
 * 命令；`read-only` 不打标签，低令牌因此写不了普通文件（包括工作区）。两种
 * 访问级别都只管辖写：读取、网络与进程可见性不受限，所以 enforcement 是 `partial`。
 *
 * `danger-full-access` 不在本 provider 内实现——它必须由显式 full-access
 * provider 承担，否则这里会抛 `SandboxUnavailableError`。
 *
 * 命令被包成 `powershell -File sandbox-run.ps1 ...`，现有 shell/jobs 消费方
 * 继续用 `shell: true` spawn 即可，不需要知道 runner 存在。runner 不可用或
 * Win32 操作失败时 fail-closed，绝不无限制 spawn。
 *
 * @module @new-harness/sandbox-windows-low/os
 */

import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { Context } from 'cordis'
import { SandboxDeniedError, SandboxService, SandboxUnavailableError } from '@new-harness/sandbox'
import type { SandboxPrepared, SandboxRequest } from '@new-harness/sandbox'

/** `WindowsOsSandboxProvider` 的选项。 */
export interface WindowsOsSandboxOptions {
  /** 允许写的工作区根（也是 cwd 的边界）。 */
  readonly root: string
  /** 部署默认访问级别；默认 `workspace-write`。 */
  readonly access?: 'read-only' | 'workspace-write'
  /** 命中任一字串的命令被拒绝。 */
  readonly deny?: readonly string[]
  /** PowerShell 可执行文件；默认 `powershell.exe`。 */
  readonly powershell?: string
  /** runner 脚本路径；默认本包的 `sandbox-run.ps1`。 */
  readonly runnerScript?: string
  /** workspace-write 的私有临时目录相对根目录名；默认 `.sandbox-tmp`。 */
  readonly tempDirName?: string
}

/** runner 脚本的位置。 */
const DEFAULT_RUNNER = fileURLToPath(new URL('./sandbox-run.ps1', import.meta.url))

/**
 * 给 Windows shell 的一个参数加引号（cmd.exe 视角）。
 * @param value - 参数文本。
 * @returns 带引号的参数。
 */
function quoteWindows(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`
}

/** Windows OS sandbox provider。 */
export class WindowsOsSandboxProvider extends SandboxService {
  private readonly root: string
  private readonly defaultAccess: 'read-only' | 'workspace-write'
  private readonly deny: readonly string[]
  private readonly powershell: string
  private readonly runnerScript: string
  private readonly tempDir: string
  private ready: Promise<void> | undefined

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param options - 根目录、默认访问级别、拒绝子串与 runner 配置。
   */
  constructor(ctx: Context, options: WindowsOsSandboxOptions) {
    super(ctx)
    if (process.platform !== 'win32') {
      throw new Error('Windows OS sandbox provider requires Windows')
    }
    this.root = resolve(options.root)
    this.defaultAccess = options.access ?? 'workspace-write'
    this.deny = options.deny ?? []
    this.powershell = options.powershell ?? 'powershell.exe'
    this.runnerScript = options.runnerScript ?? DEFAULT_RUNNER
    this.tempDir = join(this.root, options.tempDirName ?? '.sandbox-tmp')
  }

  /**
   * 检查 cwd/deny、探测 runner 与根目录完整性状态，返回包好的 runner 命令。
   * @param request - 命令、目录与可选访问级别。
   * @returns 包好的命令、生效访问级别与 `partial` 强制执行。
   */
  async prepare(request: SandboxRequest): Promise<SandboxPrepared> {
    const access = request.access ?? this.defaultAccess
    if (access === 'danger-full-access') {
      throw new SandboxUnavailableError(
        access,
        'the Windows ACL backend only enforces read-only and workspace-write; select danger-full-access only with the full-access provider.',
      )
    }
    if (this.defaultAccess === 'read-only' && access === 'workspace-write') {
      throw new SandboxUnavailableError(
        access,
        'the configured Windows sandbox defaults to read-only and cannot widen a single call; deploy a workspace-write backend instead.',
      )
    }
    const cwd = resolve(request.cwd)
    const rel = relative(this.root, cwd)
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new SandboxDeniedError(`cwd "${request.cwd}" is outside the sandbox root "${this.root}"`)
    }
    for (const pattern of this.deny) {
      if (pattern.length > 0 && request.command.includes(pattern)) {
        throw new SandboxDeniedError(`command denied by sandbox: contains "${pattern}"`)
      }
    }
    await this.ensureReady(access)
    if (access === 'read-only' && await this.rootIsLowIntegrity()) {
      throw new SandboxUnavailableError(
        access,
        `workspace "${this.root}" already carries a Low integrity label, so a low-token command could still write it; read-only cannot be enforced after a workspace-write deployment. Use a fresh workspace or deploy workspace-write.`,
      )
    }
    const encoded = Buffer.from(request.command, 'utf8').toString('base64')
    const parts = [
      quoteWindows(this.powershell),
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      quoteWindows(this.runnerScript),
      '-Access',
      access,
      '-Root',
      quoteWindows(this.root),
      '-Temp',
      quoteWindows(this.tempDir),
      '-Cwd',
      quoteWindows(cwd),
      '-EncodedCommand',
      quoteWindows(encoded),
    ]
    return { command: parts.join(' '), cwd, access, enforcement: 'partial' }
  }

  /**
   * 探测 PowerShell、icacls 与 runner 脚本；失败时抛 `SandboxUnavailableError`。
   * @param access - 失败信息里报告的访问级别。
   */
  private async ensureReady(access: 'read-only' | 'workspace-write'): Promise<void> {
    this.ready ??= (async () => {
      const run = promisify(execFile)
      // 进程创建在满载时可能瞬时失败；探测最多重试 3 次，仍失败则失败关闭。
      let lastError: unknown
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await run(this.powershell, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
            timeout: 10_000,
            windowsHide: true,
          })
          lastError = undefined
          break
        } catch (error) {
          lastError = error
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
      }
      if (lastError !== undefined) {
        throw new SandboxUnavailableError(
          access,
          `Windows sandbox runner "${this.powershell}" cannot start (${lastError instanceof Error ? lastError.message : String(lastError)}); ensure PowerShell is available or switch the consumer to danger-full-access.`,
        )
      }
      if (this.runnerScript.length === 0) {
        throw new SandboxUnavailableError(access, 'Windows sandbox runner script path is empty.')
      }
      try {
        await run('icacls', [this.root], { timeout: 10_000, windowsHide: true })
      } catch (error) {
        throw new SandboxUnavailableError(
          access,
          `icacls cannot inspect "${this.root}" (${error instanceof Error ? error.message : String(error)}); the ACL backend is not usable.`,
        )
      }
    })()
    try {
      await this.ready
    } catch (error) {
      this.ready = undefined
      throw error
    }
  }

  /**
   * 检查根目录是否已带 Low 完整性标签。
   * @returns 带 Low 标签时为 true。
   */
  private async rootIsLowIntegrity(): Promise<boolean> {
    try {
      const { stdout } = await promisify(execFile)('icacls', [this.root], {
        timeout: 10_000,
        windowsHide: true,
      })
      return /Low Mandatory Level/i.test(stdout)
    } catch {
      // 读不到就按「可能带标签」处理：read-only 失败关闭，不赌。
      return true
    }
  }
}
