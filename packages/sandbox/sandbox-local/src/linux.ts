/**
 * Linux OS 级 sandbox provider：用 bubblewrap（`bwrap`）给子进程做文件系统隔离。
 *
 * `read-only` 只把宿主根只读挂载进来；`workspace-write` 额外把工作区根以可写
 * 方式 bind 进来，并挂一个私有 tmpfs 作为临时区。runner 不可用时抛
 * `SandboxUnavailableError`，绝不退化成不加限制的 spawn。
 *
 * @module @new-harness/sandbox-local/linux
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isAbsolute, relative, resolve } from 'node:path'
import type { Context } from 'cordis'
import { SandboxDeniedError, SandboxService, SandboxUnavailableError } from '@new-harness/sandbox'
import type { SandboxAccess, SandboxPrepared, SandboxRequest } from '@new-harness/sandbox'

/** `LinuxBwrapSandboxProvider` 的选项。 */
export interface LinuxBwrapSandboxOptions {
  /** 允许写的工作区根（也是 cwd 的边界）。 */
  readonly root: string
  /** 部署默认访问级别；默认 `workspace-write`。 */
  readonly access?: 'read-only' | 'workspace-write'
  /** 命中任一字串的命令被拒绝。 */
  readonly deny?: readonly string[]
  /** bwrap 可执行文件；默认 `bwrap`（测试可注入）。 */
  readonly runner?: string
  /** 容器内 shell；默认 `/bin/sh`。 */
  readonly shell?: string
}

/** 默认的 bwrap 可执行文件名。 */
const DEFAULT_RUNNER = 'bwrap'

/** 默认容器内 shell。 */
const DEFAULT_SHELL = '/bin/sh'

/**
 * 把单个参数包成 POSIX shell 安全形式。
 * @param value - 原始参数。
 * @returns 单引号包裹并转义后的参数。
 */
export function quoteShell(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * 把 argv 拼成一条 POSIX shell 命令。
 * @param argv - 参数数组。
 * @returns 可直接交给 shell 的命令字符串。
 */
export function shellJoin(argv: readonly string[]): string {
  return argv.map((item) => quoteShell(item)).join(' ')
}

/**
 * 生成 bwrap 的 argv（不含 runner 本身）。
 *
 * 纯函数，测试不依赖当前平台；参数顺序与 README 的说明一致。
 * @param access - `read-only` 或 `workspace-write`。
 * @param root - 可写工作区根。
 * @param cwd - 容器内工作目录。
 * @param command - 交给容器内 shell 的命令文本。
 * @param shell - 容器内 shell 路径。
 * @returns bwrap 参数。
 */
export function bwrapArguments(
  access: 'read-only' | 'workspace-write',
  root: string,
  cwd: string,
  command: string,
  shell = DEFAULT_SHELL,
): string[] {
  const args = [
    '--die-with-parent',
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
  ]
  if (access === 'workspace-write') {
    args.push(
      '--tmpfs', '/tmp',
      '--bind', resolve(root), resolve(root),
      '--setenv', 'TMPDIR', '/tmp',
    )
  }
  args.push('--chdir', resolve(cwd), '--', shell, '-c', command)
  return args
}

/** Linux bubblewrap provider。 */
export class LinuxBwrapSandboxProvider extends SandboxService {
  private readonly root: string
  private readonly defaultAccess: 'read-only' | 'workspace-write'
  private readonly deny: readonly string[]
  private readonly runner: string
  private readonly shell: string
  private available: Promise<void> | undefined

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param options - 根目录、默认访问级别、拒绝子串与 runner。
   */
  constructor(ctx: Context, options: LinuxBwrapSandboxOptions) {
    super(ctx)
    if (process.platform !== 'linux') {
      throw new Error('linux bwrap sandbox provider requires Linux')
    }
    this.root = resolve(options.root)
    this.defaultAccess = options.access ?? 'workspace-write'
    this.deny = options.deny ?? []
    this.runner = options.runner ?? DEFAULT_RUNNER
    this.shell = options.shell ?? DEFAULT_SHELL
  }

  /**
   * 检查 cwd/deny、探测 runner，然后返回包好的 bwrap 命令。
   * @param request - 命令、目录与可选访问级别。
   * @returns 包好的命令、生效访问级别与 `full` 强制执行。
   */
  async prepare(request: SandboxRequest): Promise<SandboxPrepared> {
    const access = request.access ?? this.defaultAccess
    if (access === 'danger-full-access') {
      throw new SandboxUnavailableError(
        access,
        'the Linux bwrap backend only enforces read-only and workspace-write; select danger-full-access only with the full-access provider.',
      )
    }
    if (this.defaultAccess === 'read-only' && access === 'workspace-write') {
      throw new SandboxUnavailableError(
        access,
        'the configured Linux sandbox defaults to read-only and cannot widen a single call; deploy a workspace-write backend instead.',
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
    await this.ensureAvailable(access)
    const argv = [this.runner, ...bwrapArguments(access, this.root, cwd, request.command, this.shell)]
    return { command: shellJoin(argv), cwd, access, enforcement: 'full' }
  }

  /**
   * 探测 runner 是否可用；结果缓存，失败时抛 `SandboxUnavailableError`。
   * @param access - 失败信息里报告的访问级别。
   */
  private async ensureAvailable(access: SandboxAccess): Promise<void> {
    this.available ??= (async () => {
      try {
        await promisify(execFile)(this.runner, ['--version'], { timeout: 5_000, windowsHide: true })
      } catch (error) {
        throw new SandboxUnavailableError(
          access,
          `Linux runner "${this.runner}" is not usable (${error instanceof Error ? error.message : String(error)}); install bubblewrap (bwrap) or run a kernel with Landlock enforcement.`,
        )
      }
    })()
    try {
      await this.available
    } catch (error) {
      // 失败不缓存，runner 装好后同一 provider 还能恢复。
      this.available = undefined
      throw error
    }
  }
}
