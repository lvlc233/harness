/**
 * Windows 低完整性 subprocess provider。
 *
 * 通过 PowerShell 辅助脚本把当前令牌复制成 Low Mandatory Level 的主令牌，
 * 再用 `CreateProcessAsUser` 启动 `cmd /c`。低完整性进程不能写普通中/高完整性
 * 文件；读与网络不受限制，这不是 AppContainer。
 *
 * `WindowsLowSubprocessSpawner` 可以被 per-agent 的 scoped subprocess 复用，
 * provider 只是把它挂成 `ctx.subprocess`。
 *
 * @module @new-harness/subprocess-windows-low
 */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { Context } from 'cordis'
import { SubprocessService } from '@new-harness/subprocess'
import type { SubprocessExit, SubprocessHandle, SubprocessRequest } from '@new-harness/subprocess'

/** `WindowsLowSubprocessProvider` 的选项。 */
export interface WindowsLowOptions {
  /** 默认工作目录。 */
  readonly root: string
  /** PowerShell 可执行文件；默认 `powershell.exe`。 */
  readonly powershell?: string
}

/** 低完整性 spawner；不依赖 Cordis service，可被 per-agent 复用。 */
export class WindowsLowSubprocessSpawner {
  private readonly root: string
  private readonly powershell: string
  private readonly script = fileURLToPath(new URL('./launch.ps1', import.meta.url))

  /**
   * @param options - 默认目录与 PowerShell 路径。
   */
  constructor(options: WindowsLowOptions) {
    this.root = options.root
    this.powershell = options.powershell ?? 'powershell.exe'
  }

  /**
   * 以低完整性令牌启动命令。
   * @param request - 命令、目录与环境。
   * @returns 进程句柄。
   */
  spawn(request: SubprocessRequest): SubprocessHandle {
    if (process.platform !== 'win32') throw new Error('windows-low subprocess provider requires Windows')
    if (request.shell !== true) {
      throw new Error('windows-low subprocess provider only supports shell command strings')
    }
    const cwd = request.cwd ?? this.root
    const command = Buffer.from(request.command, 'utf8').toString('base64')
    const child = spawn(this.powershell, [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      this.script,
      '-EncodedCommand',
      command,
      '-Cwd',
      cwd,
    ], {
      ...(request.env === undefined ? {} : { env: request.env }),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let settled = false
    const exited = new Promise<SubprocessExit>((resolve) => {
      const finish = (result: SubprocessExit): void => {
        if (settled) return
        settled = true
        resolve(result)
      }
      child.on('close', (code, signal) => finish({ code, signal }))
      child.on('error', (error) => finish({ code: null, signal: null, error: error.message }))
    })
    return {
      ...(child.pid === undefined ? {} : { pid: child.pid }),
      stdout: child.stdout,
      stderr: child.stderr,
      exited,
      kill(signal?: NodeJS.Signals): void {
        child.kill(signal)
      },
    }
  }
}

/** 低完整性 subprocess provider。 */
export class WindowsLowSubprocessProvider extends SubprocessService {
  private readonly spawner: WindowsLowSubprocessSpawner

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param options - 默认目录与 PowerShell 路径。
   */
  constructor(ctx: Context, options: WindowsLowOptions) {
    super(ctx)
    this.spawner = new WindowsLowSubprocessSpawner(options)
  }

  /**
   * 以低完整性令牌启动命令。
   * @param request - 命令、目录与环境。
   * @returns 进程句柄。
   */
  spawn(request: SubprocessRequest): SubprocessHandle {
    return this.spawner.spawn(request)
  }
}
