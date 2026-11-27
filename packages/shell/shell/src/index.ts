/**
 * shell seam：`ctx.shell` 的 service definition。
 *
 * 只声明“执行一条命令并返回结果”。Provider 决定本地进程、受限进程、远程
 * 会话或沙箱；审批与结果格式化属于 consumer，不在这里。
 *
 * @module @new-harness/shell
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'
import type { Agent } from '@new-harness/agent'

/** 一次命令请求。 */
export interface ShellRequest {
  /** 命令原文。 */
  readonly command: string
  /** 执行目录；provider 缺省用自己的根目录。 */
  readonly cwd?: string
  /** 超时毫秒；provider 会再按自己的上限收窄。 */
  readonly timeoutMs?: number
  /** 输出字节上限；provider 会再按自己的上限收窄。 */
  readonly maxOutputBytes?: number
  /** 取消信号。 */
  readonly signal?: AbortSignal
  /** 调用方 agent；用于 per-agent sandbox。 */
  readonly agent?: Agent
}

/** 一次命令结果。 */
export interface ShellResult {
  /** 退出码；被信号终止时可能是 null。 */
  readonly exitCode: number | null
  /** 终止信号。 */
  readonly signal: NodeJS.Signals | null
  /** 合并后的 stdout/stderr。 */
  readonly output: string
  /** 输出是否被截断。 */
  readonly truncated: boolean
  /** 是否超时。 */
  readonly timedOut: boolean
}

/**
 * shell provider 的接口。
 */
export abstract class ShellService extends Service {
  /**
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'shell')
  }

  /**
   * 执行一条命令。
   * @param request - 命令、目录、限制与取消信号。
   * @returns 退出码、信号与输出。
   */
  abstract run(request: ShellRequest): Promise<ShellResult>
}

declare module 'cordis' {
  interface Context {
    /** 由具体 provider 提供的 shell 服务。 */
    shell: ShellService
  }
}
