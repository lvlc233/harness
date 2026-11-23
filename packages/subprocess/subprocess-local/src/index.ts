/**
 * 本地 subprocess provider：用 `child_process.spawn` 启动进程。
 *
 * 只负责 start 与退出聚合；超时、取消、输出上限由上层决定。
 *
 * @module @new-harness/subprocess-local
 */

import { spawn } from 'node:child_process'
import type { Context } from 'cordis'
import { SubprocessService } from '@new-harness/subprocess'
import type { SubprocessExit, SubprocessHandle, SubprocessRequest } from '@new-harness/subprocess'

/** 本地 subprocess provider。 */
export class LocalSubprocessProvider extends SubprocessService {
  /**
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx)
  }

  /**
   * 启动进程。
   * @param request - 命令、目录与环境。
   * @returns 进程句柄。
   */
  spawn(request: SubprocessRequest): SubprocessHandle {
    const child = spawn(request.command, [...(request.args ?? [])], {
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      ...(request.env === undefined ? {} : { env: request.env }),
      shell: request.shell === true,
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
