/**
 * macOS OS 级 sandbox provider：用 `sandbox-exec -p <profile>`（Seatbelt）限制文件写入。
 *
 * `read-only` 只读整个文件系统、只允许写设备 sink；`workspace-write` 额外允许写
 * 工作区根与宿主临时目录。`sandbox-exec` 不存在或 profile 无法生成时抛
 * `SandboxUnavailableError`，绝不无限制运行。
 *
 * @module @new-harness/sandbox-local/macos
 */

import { accessSync, constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, relative, resolve } from 'node:path'
import type { Context } from 'cordis'
import { SandboxDeniedError, SandboxService, SandboxUnavailableError } from '@new-harness/sandbox'
import type { SandboxPrepared, SandboxRequest } from '@new-harness/sandbox'
import { shellJoin } from './linux.ts'

/** `MacosSeatbeltSandboxProvider` 的选项。 */
export interface MacosSeatbeltSandboxOptions {
  /** 允许写的工作区根（也是 cwd 的边界）。 */
  readonly root: string
  /** 部署默认访问级别；默认 `workspace-write`。 */
  readonly access?: 'read-only' | 'workspace-write'
  /** 命中任一字串的命令被拒绝。 */
  readonly deny?: readonly string[]
  /** sandbox-exec 路径；默认 `/usr/bin/sandbox-exec`。 */
  readonly runner?: string
  /** workspace-write 额外允许写的临时目录；默认 `os.tmpdir()`。 */
  readonly tempDir?: string
}

/** 默认的 sandbox-exec 路径。 */
const DEFAULT_RUNNER = '/usr/bin/sandbox-exec'

/**
 * 生成 Seatbelt profile。
 *
 * 只表达文件写入边界：读取、进程与网络保持放行，避免把「文件沙箱」变成
 * 不可用的全量沙箱。`read-only` 只放行设备 sink；`workspace-write` 再放行
 * 工作区根与临时目录。
 * @param access - `read-only` 或 `workspace-write`。
 * @param root - 可写工作区根。
 * @param tempDir - workspace-write 额外允许写的临时目录。
 * @returns `sandbox-exec -p` 接受的 profile 文本。
 */
export function buildSeatbeltProfile(
  access: 'read-only' | 'workspace-write',
  root: string,
  tempDir = tmpdir(),
): string {
  const sink = '(literal "/dev/null") (literal "/dev/zero") (literal "/dev/stdout") (literal "/dev/stderr")'
  const lines = [
    '(version 1)',
    '(deny default)',
    '(allow process*)',
    '(allow network*)',
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    '(allow file-read*)',
    `(allow file-write-data ${sink})`,
  ]
  if (access === 'workspace-write') {
    const paths = [...new Set([resolve(root), resolve(tempDir), '/tmp', '/private/tmp'])]
    lines.push(`(allow file-write* ${paths.map((path) => `(subpath ${JSON.stringify(path)})`).join(' ')})`)
  }
  return lines.join('\n')
}

/** macOS Seatbelt provider。 */
export class MacosSeatbeltSandboxProvider extends SandboxService {
  private readonly root: string
  private readonly defaultAccess: 'read-only' | 'workspace-write'
  private readonly deny: readonly string[]
  private readonly runner: string
  private readonly tempDir: string

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param options - 根目录、默认访问级别、拒绝子串与 runner。
   */
  constructor(ctx: Context, options: MacosSeatbeltSandboxOptions) {
    super(ctx)
    if (process.platform !== 'darwin') {
      throw new Error('macOS seatbelt sandbox provider requires macOS')
    }
    this.root = resolve(options.root)
    this.defaultAccess = options.access ?? 'workspace-write'
    this.deny = options.deny ?? []
    this.runner = options.runner ?? DEFAULT_RUNNER
    this.tempDir = resolve(options.tempDir ?? tmpdir())
  }

  /**
   * 检查 cwd/deny、探测 runner，然后返回包好的 sandbox-exec 命令。
   * @param request - 命令、目录与可选访问级别。
   * @returns 包好的命令、生效访问级别与 `full` 强制执行。
   */  async prepare(request: SandboxRequest): Promise<SandboxPrepared> {
    const access = request.access ?? this.defaultAccess
    if (access === 'danger-full-access') {
      throw new SandboxUnavailableError(
        access,
        'the macOS seatbelt backend only enforces read-only and workspace-write; select danger-full-access only with the full-access provider.',
      )
    }
    if (this.defaultAccess === 'read-only' && access === 'workspace-write') {
      throw new SandboxUnavailableError(
        access,
        'the configured macOS sandbox defaults to read-only and cannot widen a single call; deploy a workspace-write backend instead.',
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
    try {
      accessSync(this.runner, constants.X_OK)
    } catch (error) {
      throw new SandboxUnavailableError(
        access,
        `macOS runner "${this.runner}" is not usable (${error instanceof Error ? error.message : String(error)}); ensure sandbox-exec exists and is executable.`,
      )
    }
    const profile = buildSeatbeltProfile(access, this.root, this.tempDir)
    const argv = [this.runner, '-p', profile, '/bin/sh', '-c', request.command]
    return { command: shellJoin(argv), cwd, access, enforcement: 'full' }
  }
}
