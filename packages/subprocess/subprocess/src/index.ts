/**
 * subprocess seam：`ctx.subprocess` 的 service definition。
 *
 * 上层（shell、jobs）只拿 stdout/stderr、退出与 kill；本地 spawn、远程、容器
 * 或受限进程都实现同一接口。审批与输出格式不在这里。
 *
 * @module @new-harness/subprocess
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'
import type { Readable } from 'node:stream'

/** 启动一个进程的请求。 */
export interface SubprocessRequest {
  /** 命令；`shell` 为 true 时按命令行解释。 */
  readonly command: string
  /** 参数；`shell` 为 true 时通常省略。 */
  readonly args?: readonly string[]
  /** 工作目录。 */
  readonly cwd?: string
  /** 是否通过 shell 执行。 */
  readonly shell?: boolean
  /** 环境变量。 */
  readonly env?: NodeJS.ProcessEnv
}

/** 进程退出结果。 */
export interface SubprocessExit {
  /** 退出码；被信号终止或启动失败时为 null。 */
  readonly code: number | null
  /** 终止信号。 */
  readonly signal: NodeJS.Signals | null
  /** 启动失败时的错误文本。 */
  readonly error?: string
}

/** 一个已启动进程的句柄。 */
export interface SubprocessHandle {
  /** 进程 id；无法启动时省略。 */
  readonly pid?: number
  /** 标准输出。 */
  readonly stdout: Readable
  /** 标准错误。 */
  readonly stderr: Readable
  /** 退出结果。 */
  readonly exited: Promise<SubprocessExit>
  /**
   * 终止进程。
   * @param signal - 可选信号。
   */
  kill(signal?: NodeJS.Signals): void
}

/**
 * subprocess provider 的接口。
 */
export abstract class SubprocessService extends Service {
  /**
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'subprocess')
  }

  /**
   * 启动一个进程。
   * @param request - 命令、目录与环境。
   * @returns 进程句柄。
   */
  abstract spawn(request: SubprocessRequest): SubprocessHandle
}

declare module 'cordis' {
  interface Context {
    /** 由具体 provider 提供的进程启动服务。 */
    subprocess: SubprocessService
  }
}
