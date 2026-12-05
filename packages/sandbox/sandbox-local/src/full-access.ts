/**
 * `danger-full-access` provider：不做隔离，按原命令运行。
 *
 * 它不是「更强的 sandbox」，而是显式选择无限制执行的访问级别。需要 read-only /
 * workspace-write 时这里会抛 `SandboxUnavailableError`，不会假装能约束。
 *
 * @module @new-harness/sandbox-local/full-access
 */

import { isAbsolute, relative, resolve } from 'node:path'
import type { Context } from 'cordis'
import { SandboxDeniedError, SandboxService, SandboxUnavailableError } from '@new-harness/sandbox'
import type { SandboxAccess, SandboxPrepared, SandboxRequest } from '@new-harness/sandbox'

/** `FullAccessSandboxProvider` 的选项。 */
export interface FullAccessSandboxOptions {
  /** 允许的执行根目录；越界仍然拒绝。 */
  readonly root: string
  /** 命中任一字串的命令被拒绝；与 local 策略同语义。 */
  readonly deny?: readonly string[]
}

/**
 * 显式无限制 provider。
 *
 * 只用于部署默认就是 `danger-full-access` 的场景；任何更窄的请求都拒绝，
 * 因为本 provider 没有任何 OS 隔离能力。
 */
export class FullAccessSandboxProvider extends SandboxService {
  private readonly root: string
  private readonly deny: readonly string[]

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param options - 根目录与拒绝子串。
   */
  constructor(ctx: Context, options: FullAccessSandboxOptions) {
    super(ctx)
    this.root = resolve(options.root)
    this.deny = options.deny ?? []
  }

  /**
   * 放行原命令；窄访问级别请求失败关闭。
   * @param request - 命令、目录与可选访问级别。
   * @returns 原命令、访问级别与强制执行强度。
   */
  async prepare(request: SandboxRequest): Promise<SandboxPrepared> {
    const access = request.access ?? 'danger-full-access'
    if (access !== 'danger-full-access') {
      throw new SandboxUnavailableError(
        access,
        'the configured sandbox backend is danger-full-access and cannot enforce a narrower access.',
      )
    }
    if (!isInside(this.root, request.cwd)) {
      throw new SandboxDeniedError(`cwd "${request.cwd}" escapes the sandbox root`)
    }
    for (const pattern of this.deny) {
      if (pattern.length > 0 && request.command.includes(pattern)) {
        throw new SandboxDeniedError(`command denied by sandbox: contains "${pattern}"`)
      }
    }
    return { command: request.command, cwd: resolve(request.cwd), access, enforcement: 'full' }
  }
}

/**
 * 判断路径是否在根内。
 * @param root - 已解析的根。
 * @param candidate - 待检查路径。
 * @returns 在根内（含根本身）时为 true。
 */
function isInside(root: string, candidate: string): boolean {
  const path = resolve(candidate)
  const rel = relative(root, path)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** 一个总是失败关闭的 provider，用于「平台不支持/runner 不可用」的部署。 */
export class UnavailableSandboxProvider extends SandboxService {
  private readonly detail: string

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param detail - 为什么无法提供沙箱。
   */
  constructor(ctx: Context, detail: string) {
    super(ctx)
    this.detail = detail
  }

  /**
   * 总是抛 `SandboxUnavailableError`，绝不 spawn。
   * @param request - 命令、目录与可选访问级别。
   * @returns 不会返回。
   */
  async prepare(request: SandboxRequest): Promise<SandboxPrepared> {
    throw new SandboxUnavailableError(request.access ?? 'workspace-write', this.detail)
  }
}

/** 三个访问级别的全集，供 provider 校验与文档使用。 */
export const SANDBOX_ACCESS_LEVELS: readonly SandboxAccess[] = Object.freeze([
  'read-only',
  'workspace-write',
  'danger-full-access',
])
