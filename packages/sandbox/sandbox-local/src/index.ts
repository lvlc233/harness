/**
 * 本地 sandbox provider：执行目录限制在根目录内，并可按子串拒绝命令。
 *
 * 这是**策略门**，不是 OS 隔离：它不能阻止命令内部 `cd ..` 或访问绝对路径。
 * 真正的隔离需要 Windows ACL/容器等实现同一接口。
 *
 * @module @new-harness/sandbox-local
 */

import { resolve, sep } from 'node:path'
import type { Context } from 'cordis'
import { SandboxDeniedError, SandboxService } from '@new-harness/sandbox'
import type { SandboxPrepared, SandboxRequest } from '@new-harness/sandbox'

export * from './full-access.ts'
export * from './linux.ts'
export * from './macos.ts'

/** `LocalSandboxProvider` 的选项。 */
export interface LocalSandboxOptions {
  /** 允许的执行根目录。 */
  readonly root: string
  /** 命中任一字串的命令被拒绝。 */
  readonly deny?: readonly string[]
}

/** 本地 sandbox 策略 provider。 */
export class LocalSandboxProvider extends SandboxService {
  private readonly root: string
  private readonly deny: readonly string[]

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param options - 根目录与拒绝子串。
   */
  constructor(ctx: Context, options: LocalSandboxOptions) {
    super(ctx)
    this.root = resolve(options.root)
    this.deny = options.deny ?? []
  }

  /**
   * 检查目录与命令。
   * @param request - 命令与目录。
   * @returns 放行后的命令与目录。
   */
  async prepare(request: SandboxRequest): Promise<SandboxPrepared> {
    const cwd = resolve(request.cwd)
    if (cwd !== this.root && !cwd.startsWith(this.root + sep)) {
      throw new SandboxDeniedError(`cwd "${request.cwd}" escapes the sandbox root`)
    }
    for (const pattern of this.deny) {
      if (pattern.length > 0 && request.command.includes(pattern)) {
        throw new SandboxDeniedError(`command denied by sandbox: contains "${pattern}"`)
      }
    }
    return { command: request.command, cwd }
  }
}
