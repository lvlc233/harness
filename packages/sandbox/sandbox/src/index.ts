/**
 * 沙箱 seam：`ctx.sandbox` 的 service definition。
 *
 * 这是 spawn 前的准备阶段：provider 可以放行、改写命令/目录，或抛
 * `SandboxDeniedError` 拒绝。它本身不做 OS 隔离；真正的 ACL/容器 provider
 * 以后实现同一接口，shell provider 不需要改。
 *
 * @module @new-harness/sandbox
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'

/** 交给 sandbox 的命令请求。 */
export interface SandboxRequest {
  /** 命令原文。 */
  readonly command: string
  /** 解析后的执行目录。 */
  readonly cwd: string
}

/** sandbox 放行后的命令。 */
export interface SandboxPrepared {
  /** 最终执行的命令。 */
  readonly command: string
  /** 最终执行目录。 */
  readonly cwd: string
}

/** 命令被 sandbox 拒绝。 */
export class SandboxDeniedError extends Error {
  /**
   * @param message - 拒绝原因，会进入工具结果。
   */
  constructor(message: string) {
    super(message)
    this.name = 'SandboxDeniedError'
  }
}

/**
 * sandbox provider 的接口。
 */
export abstract class SandboxService extends Service {
  /**
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'sandbox')
  }

  /**
   * 准备一条命令。
   * @param request - 命令与目录。
   * @returns 放行后的命令与目录。
   */
  abstract prepare(request: SandboxRequest): Promise<SandboxPrepared>
}

declare module 'cordis' {
  interface Context {
    /** 由具体 provider 提供的沙箱服务。 */
    sandbox: SandboxService
  }
}
