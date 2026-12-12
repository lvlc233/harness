/**
 * Build service：把候选 worktree 的源码构建成 release artifact。
 *
 * 只读候选源码，产物写到 `<home>/artifacts/<id>`；live/current 一个字节都不写。
 * 三种构建各自决定哪几部分来自源码：
 *
 * - world：hostd（apps/hostd + packages）来自源码，壳/schema/bundle/buildRuntime 从
 *   current 复制；
 * - shell：只有壳 dist 来自源码，其余从 current 复制；
 * - full：hostd 与壳都来自同一个 worktree（同一次提交），用于一次改动同时碰到
 *   apps/hostd 或 packages 与 apps/studio。
 *
 * 构建前先在 worktree 里构建壳（需要时）并检查 hostd 入口能装载；artifact 的身份由
 * 内容哈希复核，不是候选自报。
 *
 * 失败一律明确：构建命令失败、超时、产物缺失、身份不符、worktree 不在候选根里。
 *
 * @module @new-harness/supervisor/build
 */

import { spawn } from 'node:child_process'
import { cp, lstat, mkdir, readFile, readdir, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { removeLinkedTree } from './links.ts'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { readReleaseIdentity, readReleaseManifest } from '../../../packages/release/src/index.ts'
import type { ReleaseIdentity, ReleaseManifest } from '../../../packages/release/src/index.ts'

/** build 的错误分类。 */
export type BuildErrorCode =
  | 'worktree-not-found'
  | 'worktree-outside'
  | 'current-artifact-missing'
  | 'build-failed'
  | 'build-timeout'
  | 'artifact-missing'
  | 'identity-mismatch'
  | 'build-invalid-request'

/** build 的明确失败。 */
export class BuildError extends Error {
  /** 错误分类。 */
  readonly code: BuildErrorCode

  /**
   * @param code - 错误分类。
   * @param message - 给人读的说明。
   */
  constructor(code: BuildErrorCode, message: string) {
    super(message)
    this.name = 'BuildError'
    this.code = code
  }
}

/** 一次构建请求。 */
export interface BuildArtifactRequest {
  /** supervisor home。 */
  readonly home: string
  /** artifact 输出根；缺省 `<home>/artifacts`，调用方应保证它在 release 根里。 */
  readonly artifactRoot?: string
  /** 候选源码 worktree 绝对路径。 */
  readonly worktree: string
  /** current release artifact 目录（hostd/schema/buildRuntime 的来源）。 */
  readonly currentArtifact: string
  /** 候选 worktree 的根（用于路径安全校验）；省略时用 `<home>/worktrees`。 */
  readonly worktreeRoot?: string
  /** 构建命令；缺省 `npm run build:studio` 的等价 argv。 */
  readonly command?: readonly string[]
  /** 构建产物目录，相对 worktree；缺省 `apps/studio/dist`。 */
  readonly output?: string
  /** 构建超时（毫秒）；缺省 180 秒。 */
  readonly timeoutMs?: number
  /** 稳定 node_modules 的来源；缺省 `<live repo>/node_modules`（由调用方传）。 */
  readonly nodeModulesSource?: string
  /** 额外环境变量。 */
  readonly env?: NodeJS.ProcessEnv
  /** 时钟；缺省 Date.now。 */
  readonly now?: () => number
}

/** 一次 world（hostd）构建请求。 */
export interface BuildWorldRequest {
  /** supervisor home。 */
  readonly home: string
  /** artifact 输出根；缺省 `<home>/artifacts`。 */
  readonly artifactRoot?: string
  /** 候选源码 worktree 绝对路径。 */
  readonly worktree: string
  /** current release artifact 目录（schema/shell/buildRuntime 的来源）。 */
  readonly currentArtifact: string
  /** 候选 worktree 的根（路径安全校验）。 */
  readonly worktreeRoot?: string
  /** 构建前检查命令；缺省仓库 check。 */
  readonly checkCommand?: readonly string[]
  /** 检查超时（毫秒）；缺省 180 秒。 */
  readonly timeoutMs?: number
  /** 稳定 node_modules 的来源。 */
  readonly nodeModulesSource?: string
  /** 额外环境变量。 */
  readonly env?: NodeJS.ProcessEnv
  /** 时钟；缺省 Date.now。 */
  readonly now?: () => number
  /**
   * 壳内容来源：给出 worktree 里的 dist 目录时，artifact 的壳用这份构建产物，
   * 与 hostd 同源（一次提交同时改了世界与壳）；省略时壳从 current 复制。
   */
  readonly shellDist?: string
}

/** 一次 full（hostd + 壳）构建请求：两份内容都来自同一个 worktree。 */
export interface BuildFullRequest extends BuildArtifactRequest {
  /** 构建前检查命令；缺省用稳定 tsx 装载候选 hostd 入口。 */
  readonly checkCommand?: readonly string[]
}

/** 一次构建的结果。 */
export interface BuildArtifactResult {
  /** 构建 id；artifact 目录名。 */
  readonly id: string
  /** artifact 绝对路径。 */
  readonly artifactDir: string
  /** 内容身份。 */
  readonly releaseId: string
  /** artifact 声明。 */
  readonly manifest: ReleaseManifest
  /** 构建耗时（毫秒）。 */
  readonly durationMs: number
  /** 构建输出末尾若干行。 */
  readonly logTail: readonly string[]
}

/** 默认构建超时：180 秒。 */
export const DEFAULT_BUILD_TIMEOUT_MS = 180_000

/** 默认构建产物目录（相对 worktree）。 */
export const DEFAULT_BUILD_OUTPUT = 'apps/studio/dist'

/** world 构建时 hostd 源码入口（相对 worktree）。 */
export const HOSTD_SOURCE_ENTRY = 'apps/hostd/src/bin.ts'

/** world artifact 的 hostd 启动入口（相对 artifact 的 hostd 目录）。 */
const HOSTD_LAUNCHER = 'server.mjs'

/**
 * 默认 world 构建检查：用稳定 node_modules 里的 tsx 装载候选 hostd 入口并带 --help，
 * 语法错误、入口导入失败都会在 artifact 生成前失败。
 *
 * 不在 worktree 里跑整仓 tsc：候选源码来自 worktree、workspace 包来自稳定的
 * live node_modules，两套源码路径的同一类型会互相冲突，那不是候选代码的问题。
 * @param worktree - 候选源码根。
 * @param nodeModules - 稳定 node_modules 根。
 * @returns argv。
 */
export function defaultWorldCheckCommand(worktree: string, nodeModules: string): readonly string[] {
  return [
    process.execPath,
    join(nodeModules, 'tsx', 'dist', 'cli.mjs'),
    join(worktree, HOSTD_SOURCE_ENTRY),
    '--help',
  ]
}

/**
 * 默认构建命令：在 worktree 根跑 Studio 的构建。
 * @returns argv。
 */
export function defaultBuildCommand(): readonly string[] {
  return process.platform === 'win32'
    ? ['npm.cmd', 'run', 'build:studio']
    : ['npm', 'run', 'build:studio']
}

/**
 * 把一段输出压成末尾若干行。
 * @param text - 完整输出。
 * @param lines - 保留行数。
 * @returns 文本行。
 */
function tailOf(text: string, lines = 30): string[] {
  return text.split(/\r?\n/).filter((line) => line.trim() !== '').slice(-lines)
}

/**
 * 在 worktree 里跑一次构建命令。
 * @param worktree - 工作目录。
 * @param command - argv。
 * @param timeoutMs - 超时。
 * @param env - 环境变量。
 * @param options - 是否经平台 shell；默认 Windows 为 true（npm/.cmd），子 agent 用 false 保留带空格的 instruction。
 * @returns 输出与退出码。
 */
export async function runChildProcess(
  worktree: string,
  command: readonly string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  options?: { readonly shell?: boolean },
): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  if (command.length === 0 || command[0] === undefined || command[0] === '') {
    throw new BuildError('build-invalid-request', 'build command must have at least one argv element')
  }
  const [executable, ...args] = command
  const child = spawn(executable, args, {
    cwd: worktree,
    env,
    // Windows 上 npm 是 .cmd，需要经 shell；子 agent 的 instruction 必须按 argv 传，不能经 shell 拆分。
    shell: options?.shell ?? process.platform === 'win32',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  const collect = (chunk: Buffer): void => {
    output += chunk.toString('utf8')
    if (output.length > 200_000) output = output.slice(-100_000)
  }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  const result = await new Promise<{ code: number | null; timedOut: boolean }>((resolvePromise) => {
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      // Windows 上 shell 拉起的构建进程树要整体杀掉，否则超时后它还会占着候选目录。
      if (process.platform === 'win32' && child.pid !== undefined) {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      } else {
        child.kill('SIGTERM')
        setTimeout(() => { child.kill('SIGKILL') }, 2_000)
      }
    }, timeoutMs)
    child.once('exit', (code) => {
      clearTimeout(timer)
      resolvePromise({ code, timedOut })
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      output += `\n${error.message}`
      resolvePromise({ code: null, timedOut })
    })
  })

  return { code: result.code, output, timedOut: result.timedOut }
}

/**
 * 确保 worktree 里的 node_modules 指向稳定副本，而不是 agent 改过的目录。
 * @param worktree - 候选源码。
 * @param source - 稳定 node_modules 目录。
 */
async function ensureStableNodeModules(worktree: string, source: string): Promise<void> {
  const target = join(worktree, 'node_modules')
  const sourceInfo = await stat(source).catch(() => undefined)
  if (sourceInfo === undefined || !sourceInfo.isDirectory()) {
    throw new BuildError('build-invalid-request', `stable node_modules source ${source} is not a directory`)
  }
  const existing = await lstat(target).catch(() => undefined)
  if (existing !== undefined && existing.isSymbolicLink()) {
    const current = await stat(target).then((info) => info.isDirectory()).catch(() => false)
    if (current) return
    await unlink(target).catch(() => undefined)
  } else if (existing !== undefined) {
    // 真目录：候选里的依赖可能是 agent 改过的；删掉换稳定链接，不拿它当身份。
    await removeLinkedTree(target)
  }
  const type = process.platform === 'win32' ? 'junction' : 'dir'
  const { symlink } = await import('node:fs/promises')
  try {
    await symlink(source, target, type)
  } catch (error) {
    throw new BuildError(
      'build-failed',
      `cannot link stable node_modules from ${source} into ${target}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * 列出候选 packages 根里的 workspace 包：包名 → 目录。
 *
 * 壳 artifact 的 hostd 从 current 复制，可能根本没有 packages 目录（测试夹具、
 * 只装 hostd 的旧 world）：`required=false` 时这是正常的“没有候选包”，只返回空表；
 * world 构建要求候选包存在，缺目录或缺 @new-harness 包都明确失败，不静默降级。
 * @param packagesRoot - artifact 里的候选 packages 根。
 * @param required - 是否要求这里必须有候选包。
 * @returns 包名到目录的映射。
 */
async function candidatePackages(packagesRoot: string, required: boolean): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  const info = await stat(packagesRoot).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (info === undefined || !info.isDirectory()) {
    if (!required) return found
    throw new BuildError('artifact-missing', `candidate packages root ${packagesRoot} is not a directory`)
  }
  const groups = await readdir(packagesRoot, { withFileTypes: true })
  for (const group of groups) {
    if (!group.isDirectory()) continue
    const children = await readdir(join(packagesRoot, group.name), { withFileTypes: true }).catch(() => [])
    for (const child of children) {
      if (!child.isDirectory()) continue
      const directory = join(packagesRoot, group.name, child.name)
      try {
        const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) as { name?: unknown }
        if (typeof manifest.name === 'string' && manifest.name.startsWith('@new-harness/')) {
          found.set(manifest.name, directory)
        }
      } catch {
        // 没有 package.json 的目录不是 workspace 包；不把它们当作候选包。
      }
    }
  }
  if (required && found.size === 0) {
    throw new BuildError('artifact-missing', `candidate packages under ${packagesRoot} contain no @new-harness package`)
  }
  return found
}

/**
 * 给 artifact 建 node_modules 解析层：@new-harness/* 优先指向候选包，
 * 其余（外部依赖、候选里没有的内部包）指向稳定 live node_modules。
 *
 * 候选包存在但入口坏了会在装载时报错，不会回落 live 包。
 * @param artifactDir - artifact 根。
 * @param stableModules - 稳定 node_modules 目录。
 * @param packagesRoot - artifact 里的候选 packages 根。
 * @param options - `requireCandidatePackages`：world 构建要求候选包存在，壳构建允许没有。
 */
async function linkArtifactDependencies(
  artifactDir: string,
  stableModules: string,
  packagesRoot: string,
  options: { readonly requireCandidatePackages: boolean },
): Promise<void> {
  const candidates = await candidatePackages(packagesRoot, options.requireCandidatePackages)
  const modules = join(artifactDir, 'node_modules')
  await mkdir(join(modules, '@new-harness'), { recursive: true })
  for (const [name, directory] of candidates) {
    await symlink(directory, join(modules, name), process.platform === 'win32' ? 'junction' : 'dir')
  }
  const stableEntries = await readdir(stableModules)
  for (const entry of stableEntries) {
    if (entry === '@new-harness') continue
    const source = join(stableModules, entry)
    // 顶层文件（.package-lock.json 之类）不是可解析模块，也不该链成目录链接。
    const info = await stat(source)
    if (!info.isDirectory()) continue
    const target = join(modules, entry)
    const exists = await lstat(target).catch(() => undefined)
    if (exists !== undefined) continue
    await symlink(source, target, process.platform === 'win32' ? 'junction' : 'dir')
  }
  // 候选 worktree 里没有的内部包：用稳定 live 副本补齐；候选里有的绝不覆盖。
  // 稳定副本可以只有外部依赖（夹具、精简部署），没有 @new-harness 就没有可补的内部包。
  const internalRoot = join(stableModules, '@new-harness')
  const internalInfo = await stat(internalRoot).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (internalInfo !== undefined && internalInfo.isDirectory()) {
    for (const entry of await readdir(internalRoot)) {
      if (candidates.has(`@new-harness/${entry}`)) continue
      await symlink(join(internalRoot, entry), join(modules, '@new-harness', entry), process.platform === 'win32' ? 'junction' : 'dir')
    }
  }
}

/** 首个 world 的数据 schema 版本；schema 目录的内容就是这一行。 */
export const FIRST_WORLD_SCHEMA_VERSION = 'studio-b'

/** schema 目录里唯一的文件名。 */
const SCHEMA_FILE = 'schema.json'

/**
 * 首个 world 的 schema 文本。
 *
 * schema 是这个世界的数据格式身份：它参与 release 身份哈希，也是候选与 current
 * 比对的那一格。首个 world 没有上一份可以继承，所以它的内容在这里定义一次。
 * @returns schema 文件内容。
 */
export function firstWorldSchemaText(): string {
  return `{ "schemaVersion": "${FIRST_WORLD_SCHEMA_VERSION}" }\n`
}

/**
 * artifact 的 hostd 启动入口：用 artifact 自己的解析层装载它自己的 hostd 源码。
 *
 * 与 `HOSTD_LAUNCHER` 同名文件一致；写成常量是因为首个 world 与候选 world 必须
 * 是同一个 launcher，否则两者的启动行为会悄悄分叉。
 */
const HOSTD_LAUNCHER_SOURCE = `import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const artifactRoot = join(here, '..')
const child = spawn(process.execPath, [
  join(artifactRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
  join(here, 'src', 'apps', 'hostd', 'src', 'bin.ts'),
  ...process.argv.slice(2),
], { cwd: artifactRoot, stdio: 'inherit', env: process.env })
child.on('exit', (code, signal) => process.exit(code ?? (signal === null ? 1 : 0)))
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { child.kill(sig) })
`

/** 组装一份 world artifact 的输入。 */
interface AssembleWorldRequest {
  /** artifact 目录名。 */
  readonly id: string
  /** artifact 输出根；目录会建在它下面。 */
  readonly artifactsRoot: string
  /** 源码根：仓库或候选 worktree。 */
  readonly source: string
  /** 发布名；不参与身份。 */
  readonly name: string
  /** schema 来源：沿用上一份 artifact 的目录，或首个 world 现写一段文本。 */
  readonly schema: { readonly dir: string } | { readonly text: string }
  /** 壳产物目录。 */
  readonly shellDist: string
  /** 捆绑的第一方能力：在 artifact 里的相对路径与来源。 */
  readonly bundles: readonly { readonly path: string; readonly from: string }[]
  /** 壳入口文件，相对壳目录。 */
  readonly entry: string
  /** 构建运行时声明。 */
  readonly buildRuntime: ReleaseManifest['buildRuntime']
  /** 依赖解析层来源（稳定 node_modules）。 */
  readonly nodeModulesSource: string
  /** 检查与装载超时。 */
  readonly timeoutMs: number
  /** 装载检查命令；缺省用 artifact 自己的 hostd 入口带 --help。 */
  readonly checkCommand?: readonly string[]
  /** 额外环境变量。 */
  readonly env?: NodeJS.ProcessEnv
}

/** 组装结果。 */
interface AssembleWorldResult {
  /** artifact 绝对路径。 */
  readonly artifactDir: string
  /** 内容身份。 */
  readonly identity: ReleaseIdentity
  /** 装载检查的输出末尾。 */
  readonly logTail: readonly string[]
}

/**
 * 把源码、壳、schema 与依赖层组装成一份可启动的 world artifact。
 *
 * 首个 world 与候选 world 走同一段代码：两者的差别只在 schema 与壳从哪来、
 * 捆绑能力有几项。分成两份实现会让「首个能跑、候选跑不起来」这种分叉永远查不出来。
 * 失败时删掉半成品目录，不留一个看似可用的 artifact。
 * @param request - 组装输入。
 * @returns artifact 路径、身份与检查输出。
 */
async function assembleWorld(request: AssembleWorldRequest): Promise<AssembleWorldResult> {
  const artifactDir = join(request.artifactsRoot, request.id)
  try {
    await mkdir(artifactDir, { recursive: true })
    // 源码：apps/hostd + packages/**；packages 里就是候选身份。
    await cp(join(request.source, 'apps', 'hostd'), join(artifactDir, 'hostd', 'src', 'apps', 'hostd'), { recursive: true })
    await cp(join(request.source, 'packages'), join(artifactDir, 'hostd', 'packages'), {
      recursive: true,
      filter: (source: string) => !source.includes(`${sep}node_modules`) && !source.includes(`${sep}.git`),
    })
    if ('dir' in request.schema) {
      await cp(request.schema.dir, join(artifactDir, 'schema'), { recursive: true })
    } else {
      await mkdir(join(artifactDir, 'schema'), { recursive: true })
      await writeFile(join(artifactDir, 'schema', SCHEMA_FILE), request.schema.text, 'utf8')
    }
    await cp(request.shellDist, join(artifactDir, 'shell'), { recursive: true })
    for (const bundle of request.bundles) {
      await cp(bundle.from, join(artifactDir, bundle.path), { recursive: true })
    }
    await writeFile(join(artifactDir, 'hostd', HOSTD_LAUNCHER), HOSTD_LAUNCHER_SOURCE, 'utf8')
    await linkArtifactDependencies(artifactDir, resolve(request.nodeModulesSource), join(artifactDir, 'hostd', 'packages'), { requireCandidatePackages: true })
    // 在组装好的 artifact 上装载 hostd 入口做检查：语法/入口错误在这里失败，
    // 不会生成一个看起来可 keep 的 artifact，也不会回落 live 包。
    const check = await runChildProcess(
      artifactDir,
      request.checkCommand ?? [
        process.execPath,
        join(resolve(request.nodeModulesSource), 'tsx', 'dist', 'cli.mjs'),
        join(artifactDir, 'hostd', 'src', 'apps', 'hostd', 'src', 'bin.ts'),
        '--help',
      ],
      request.timeoutMs,
      { ...process.env, ...request.env },
    )
    if (check.timedOut) {
      throw new BuildError(
        'build-timeout',
        `world check in artifact did not finish within ${request.timeoutMs}ms; last output: ${tailOf(check.output, 8).join(' | ')}`,
      )
    }
    if (check.code !== 0) {
      throw new BuildError(
        'build-failed',
        `world check failed with exit ${String(check.code)}; last output: ${tailOf(check.output, 12).join(' | ')}`,
      )
    }
    const manifest: ReleaseManifest = {
      name: request.name,
      hostd: 'hostd',
      hostdEntry: HOSTD_LAUNCHER,
      shell: 'shell',
      schema: 'schema',
      bundle: request.bundles.map((bundle) => bundle.path),
      entry: request.entry,
      buildRuntime: request.buildRuntime,
    }
    await writeFile(join(artifactDir, 'release.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    return {
      artifactDir,
      identity: await readReleaseIdentity(artifactDir),
      logTail: Object.freeze(tailOf(check.output)),
    }
  } catch (error) {
    await removeLinkedTree(artifactDir)
    if (error instanceof BuildError) throw error
    throw new BuildError(
      'build-failed',
      `cannot assemble world artifact in ${artifactDir}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/** 从源码构建首个 world 的请求。 */
export interface BuildFirstWorldRequest {
  /** 源码根（仓库）。 */
  readonly repo: string
  /** artifact 输出根；首个 world 必须落在 release 根里，bootstrap 才认。 */
  readonly artifactsRoot: string
  /** 壳产物目录（仓库里构建好的 studio dist）。 */
  readonly shellDist: string
  /** 依赖解析层来源（仓库 node_modules）。 */
  readonly nodeModulesSource: string
  /** artifact 目录名；缺省随机 8 位。 */
  readonly id?: string
  /** 装载检查超时。 */
  readonly timeoutMs?: number
  /** 装载检查命令；缺省用 artifact 自己的 hostd 入口带 --help。 */
  readonly checkCommand?: readonly string[]
  /** 额外环境变量。 */
  readonly env?: NodeJS.ProcessEnv
  /** 时钟；缺省 Date.now。 */
  readonly now?: () => number
}

/**
 * 从源码构建首个 world：没有 current 可继承。
 *
 * 候选构建的 schema、壳与 buildRuntime 都来自 current；首个 world 没有 current，
 * 所以这三样必须各自有来源：schema 用 {@link firstWorldSchemaText}，壳用仓库里
 * 已构建的 dist，运行时用仓库自己的 node/tsx 版本。这也是「首装」唯一缺的那一步——
 * 缺了它，一个 home 永远只能靠仓库外的手工组装启动。
 * @param request - 构建请求。
 * @returns 构建结果。
 */
export async function buildFirstWorldArtifact(request: BuildFirstWorldRequest): Promise<BuildArtifactResult> {
  const repo = resolve(request.repo)
  const shellDist = resolve(request.shellDist)
  const nodeModules = resolve(request.nodeModulesSource)
  const entry = join(repo, HOSTD_SOURCE_ENTRY)
  const entryInfo = await stat(entry).catch(() => undefined)
  if (entryInfo === undefined || !entryInfo.isFile()) {
    throw new BuildError('artifact-missing', `repo ${repo} has no hostd entry ${HOSTD_SOURCE_ENTRY}`)
  }
  const shellIndex = await stat(join(shellDist, 'index.html')).catch(() => undefined)
  if (shellIndex === undefined || !shellIndex.isFile()) {
    throw new BuildError(
      'artifact-missing',
      `shell build ${shellDist} has no index.html; run "npm run build:studio" before building the first world`,
    )
  }
  const started = (request.now ?? Date.now)()
  const id = request.id ?? randomUUID().slice(0, 8)
  const built = await assembleWorld({
    id,
    artifactsRoot: resolve(request.artifactsRoot),
    source: repo,
    name: `world-${id}`,
    schema: { text: firstWorldSchemaText() },
    shellDist,
    bundles: [],
    entry: 'index.html',
    buildRuntime: await describeBuildRuntime(nodeModules),
    nodeModulesSource: nodeModules,
    timeoutMs: request.timeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS,
    ...(request.checkCommand === undefined ? {} : { checkCommand: request.checkCommand }),
    ...(request.env === undefined ? {} : { env: request.env }),
  })
  return {
    id,
    artifactDir: built.artifactDir,
    releaseId: built.identity.releaseId,
    manifest: built.identity.manifest,
    durationMs: (request.now ?? Date.now)() - started,
    logTail: built.logTail,
  }
}

/**
 * 读出构建运行时：仓库自己的 node 与 tsx 版本。
 *
 * `hash` 是这两者拼起来的哈希，参与 release 身份——换 node 或 tsx 会让世界变成
 * 另一个，这是事实而不是噪声。版本读不到就失败，不写一个假版本进去。
 * @param nodeModules - 依赖解析层根目录。
 * @returns 构建运行时声明。
 */
async function describeBuildRuntime(nodeModules: string): Promise<ReleaseManifest['buildRuntime']> {
  const manifestPath = join(nodeModules, 'tsx', 'package.json')
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch (error) {
    throw new BuildError(
      'build-invalid-request',
      `cannot read tsx version from ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const version = (parsed as { version?: unknown }).version
  if (typeof version !== 'string' || version === '') {
    throw new BuildError('build-invalid-request', `${manifestPath} has no version`)
  }
  const node = process.version
  const hash = createHash('sha256').update(`node:${node}\ntsx:${version}`).digest('hex').slice(0, 16)
  return { node, tsx: version, hash }
}

/**
 * 从候选 worktree 构建一个 world（hostd）release artifact。
 *
 * hostd 源码从 worktree 复制（apps/hostd），启动入口是 artifact 里的 launcher：
 * 它用稳定 node_modules 里的 tsx 装载候选 hostd 源码。schema / shell / bundle /
 * buildRuntime 沿用 current；hostd 内容变化产生新的 releaseId。
 *
 * 构建前在 worktree 里跑 check，坏语法/类型错误在 artifact 生成前失败。
 * @param request - 构建请求。
 * @returns 构建结果。
 */
export async function buildWorldArtifact(request: BuildWorldRequest): Promise<BuildArtifactResult> {
  const home = resolve(request.home)
  const worktree = resolve(request.worktree)
  const worktreeRoot = resolve(request.worktreeRoot ?? join(home, 'worktrees'))
  const inside = relative(worktreeRoot, worktree)
  if (inside === '' || inside.startsWith('..') || isAbsolute(inside) || resolve(worktreeRoot, inside) !== worktree) {
    throw new BuildError('worktree-outside', `build source ${worktree} is not inside ${worktreeRoot}`)
  }
  const worktreeInfo = await stat(worktree).catch(() => undefined)
  if (worktreeInfo === undefined || !worktreeInfo.isDirectory()) {
    throw new BuildError('worktree-not-found', `build source ${worktree} does not exist`)
  }
  const currentArtifact = resolve(request.currentArtifact)
  let currentManifest: ReleaseManifest
  let currentIdentity: ReleaseIdentity
  try {
    currentManifest = await readReleaseManifest(currentArtifact)
    currentIdentity = await readReleaseIdentity(currentArtifact)
  } catch (error) {
    throw new BuildError(
      'current-artifact-missing',
      `current artifact ${currentArtifact} is unreadable: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const hostdEntry = join(worktree, HOSTD_SOURCE_ENTRY)
  const entryInfo = await stat(hostdEntry).catch(() => undefined)
  if (entryInfo === undefined || !entryInfo.isFile()) {
    throw new BuildError('artifact-missing', `worktree ${worktree} has no hostd entry ${HOSTD_SOURCE_ENTRY}`)
  }
  if (request.nodeModulesSource === undefined) {
    throw new BuildError('build-invalid-request', 'world build needs a stable node_modules source for external dependencies')
  }
  const stableModules = resolve(request.nodeModulesSource)
  const started = (request.now ?? Date.now)()
  const id = randomUUID().slice(0, 8)
  const artifactsRoot = resolve(request.artifactRoot ?? join(home, 'artifacts'))
  const built = await assembleWorld({
    id,
    artifactsRoot,
    source: worktree,
    name: `${request.shellDist === undefined ? 'world' : 'full'}-${id}`,
    schema: { dir: join(currentArtifact, currentManifest.schema) },
    shellDist: request.shellDist === undefined
      ? join(currentArtifact, currentManifest.shell)
      : resolve(request.shellDist),
    bundles: currentManifest.bundle.map((path) => ({ path, from: join(currentArtifact, path) })),
    entry: currentManifest.entry,
    buildRuntime: currentManifest.buildRuntime,
    nodeModulesSource: stableModules,
    timeoutMs: request.timeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS,
    ...(request.checkCommand === undefined ? {} : { checkCommand: request.checkCommand }),
    ...(request.env === undefined ? {} : { env: request.env }),
  })
  const artifactDir = built.artifactDir
  try {
    if (built.identity.content.schema !== currentIdentity.content.schema
      || built.identity.content.bundle !== currentIdentity.content.bundle
      || built.identity.content.buildRuntime !== currentIdentity.content.buildRuntime) {
      throw new BuildError(
        'identity-mismatch',
        'built world artifact changed schema/bundle/buildRuntime; schema migration and toolchain changes are not part of a world candidate',
      )
    }
    const sameHostd = built.identity.content.hostd === currentIdentity.content.hostd
    const sameShell = built.identity.content.shell === currentIdentity.content.shell
    if (sameHostd && sameShell) {
      throw new BuildError(
        'identity-mismatch',
        request.shellDist === undefined
          ? 'built world artifact has the same hostd content as current; nothing to iterate on'
          : 'built artifact has the same hostd and shell content as current; nothing to iterate on',
      )
    }
    return {
      id,
      artifactDir,
      releaseId: built.identity.releaseId,
      manifest: built.identity.manifest,
      durationMs: (request.now ?? Date.now)() - started,
      logTail: built.logTail,
    }
  } catch (error) {
    await removeLinkedTree(artifactDir)
    throw error
  }
}

/**
 * 在候选 worktree 里构建壳，返回 dist 目录与构建输出末尾。
 *
 * 依赖解析层先换成稳定的 live node_modules，候选里被改过的依赖不参与构建。
 * @param request - worktree、稳定模块、构建命令与产物目录。
 * @returns dist 目录与输出末尾。
 */
async function buildShellDist(request: {
  readonly worktree: string
  readonly stableModules: string
  readonly command: readonly string[]
  readonly output: string
  readonly timeoutMs: number
  readonly env?: NodeJS.ProcessEnv
}): Promise<{ readonly dist: string; readonly log: string[] }> {
  await ensureStableNodeModules(request.worktree, request.stableModules)
  const build = await runChildProcess(
    request.worktree,
    request.command,
    request.timeoutMs,
    { ...process.env, ...request.env },
  )
  if (build.timedOut) {
    throw new BuildError(
      'build-timeout',
      `build in ${request.worktree} did not finish within ${request.timeoutMs}ms; last output: ${tailOf(build.output, 8).join(' | ')}`,
    )
  }
  if (build.code !== 0) {
    throw new BuildError(
      'build-failed',
      `build in ${request.worktree} failed with exit ${String(build.code)}; last output: ${tailOf(build.output, 12).join(' | ')}`,
    )
  }
  const dist = resolve(request.worktree, request.output)
  const distIndex = await stat(join(dist, 'index.html')).catch(() => undefined)
  if (distIndex === undefined || !distIndex.isFile()) {
    throw new BuildError('artifact-missing', `build in ${request.worktree} produced no ${request.output}/index.html`)
  }
  return { dist, log: tailOf(build.output) }
}

/**
 * 从同一个 worktree 构建一份 hostd 与壳同源的 artifact。
 *
 * 一次提交同时改了 packages/apps/hostd 与 apps/studio 时用它：先在 worktree 里
 * 构建壳，再按 world 的方式组装 hostd。壳与 hostd 来自同一个提交，所以 keep 之后
 * 运行的东西与源码是同一份，不需要分两次切换。
 * @param request - 构建请求。
 * @returns 构建结果。
 */
export async function buildFullArtifact(request: BuildFullRequest): Promise<BuildArtifactResult> {
  if (request.nodeModulesSource === undefined) {
    throw new BuildError('build-invalid-request', 'full build needs a stable node_modules source for the artifact dependency layer')
  }
  const worktree = resolve(request.worktree)
  const built = await buildShellDist({
    worktree,
    stableModules: resolve(request.nodeModulesSource),
    command: request.command ?? defaultBuildCommand(),
    output: request.output ?? DEFAULT_BUILD_OUTPUT,
    timeoutMs: request.timeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS,
    ...(request.env === undefined ? {} : { env: request.env }),
  })
  return await buildWorldArtifact({
    home: request.home,
    worktree,
    currentArtifact: request.currentArtifact,
    shellDist: built.dist,
    nodeModulesSource: request.nodeModulesSource,
    ...(request.artifactRoot === undefined ? {} : { artifactRoot: request.artifactRoot }),
    ...(request.worktreeRoot === undefined ? {} : { worktreeRoot: request.worktreeRoot }),
    ...(request.checkCommand === undefined ? {} : { checkCommand: request.checkCommand }),
    ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    ...(request.env === undefined ? {} : { env: request.env }),
    ...(request.now === undefined ? {} : { now: request.now }),
  })
}

/**
 * 从候选 worktree 构建一个壳 release artifact。
 *
 * 只有壳内容来自 worktree；hostd/schema/bundle/buildRuntime 复制 current 并做身份
 * 复核（必须逐字节一致），不是候选的自报。
 * @param request - 构建请求。
 * @returns 构建结果。
 */
export async function buildShellArtifact(request: BuildArtifactRequest): Promise<BuildArtifactResult> {
  const home = resolve(request.home)
  const worktree = resolve(request.worktree)
  const worktreeRoot = resolve(request.worktreeRoot ?? join(home, 'worktrees'))
  const inside = relative(worktreeRoot, worktree)
  if (inside === '' || inside.startsWith('..') || isAbsolute(inside) || resolve(worktreeRoot, inside) !== worktree) {
    throw new BuildError('worktree-outside', `build source ${worktree} is not inside ${worktreeRoot}`)
  }
  const worktreeInfo = await stat(worktree).catch(() => undefined)
  if (worktreeInfo === undefined || !worktreeInfo.isDirectory()) {
    throw new BuildError('worktree-not-found', `build source ${worktree} does not exist`)
  }
  const currentArtifact = resolve(request.currentArtifact)
  let currentManifest: ReleaseManifest
  let currentIdentity: ReleaseIdentity
  try {
    currentManifest = await readReleaseManifest(currentArtifact)
    currentIdentity = await readReleaseIdentity(currentArtifact)
  } catch (error) {
    throw new BuildError(
      'current-artifact-missing',
      `current artifact ${currentArtifact} is unreadable: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const started = (request.now ?? Date.now)()
  if (request.nodeModulesSource === undefined) {
    // 壳 artifact 也要能直接 boot：launcher 从 <artifact>/node_modules/tsx 装载 hostd，
    // 没有稳定模块来源就装不出解析层，明确拒绝而不是产出一个起不来的 artifact。
    throw new BuildError('build-invalid-request', 'shell build needs a stable node_modules source for the artifact dependency layer')
  }
  const stableModules = resolve(request.nodeModulesSource)
  const built = await buildShellDist({
    worktree,
    stableModules,
    command: request.command ?? defaultBuildCommand(),
    output: request.output ?? DEFAULT_BUILD_OUTPUT,
    timeoutMs: request.timeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS,
    ...(request.env === undefined ? {} : { env: request.env }),
  })
  const dist = built.dist

  const id = randomUUID().slice(0, 8)
  const artifactsRoot = resolve(request.artifactRoot ?? join(home, 'artifacts'))
  const artifactDir = join(artifactsRoot, id)
  try {
    await mkdir(artifactDir, { recursive: true })
    await cp(join(currentArtifact, currentManifest.hostd), join(artifactDir, 'hostd'), { recursive: true })
    await cp(join(currentArtifact, currentManifest.schema), join(artifactDir, 'schema'), { recursive: true })
    for (const bundlePath of currentManifest.bundle) {
      await cp(join(currentArtifact, bundlePath), join(artifactDir, bundlePath), { recursive: true })
    }
    await cp(dist, join(artifactDir, 'shell'), { recursive: true })
    const manifest: ReleaseManifest = {
      name: `studio-${id}`,
      hostd: 'hostd',
      hostdEntry: currentManifest.hostdEntry,
      shell: 'shell',
      schema: 'schema',
      bundle: currentManifest.bundle,
      entry: currentManifest.entry,
      buildRuntime: currentManifest.buildRuntime,
    }
    await writeFile(join(artifactDir, 'release.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    const identity = await readReleaseIdentity(artifactDir)
    if (identity.content.hostd !== currentIdentity.content.hostd
      || identity.content.schema !== currentIdentity.content.schema
      || identity.content.bundle !== currentIdentity.content.bundle
      || identity.content.buildRuntime !== currentIdentity.content.buildRuntime) {
      throw new BuildError(
        'identity-mismatch',
        'built artifact changed hostd/schema/bundle/buildRuntime; a shell candidate may only change the shell',
      )
    }
    await mkdir(artifactDir, { recursive: true })
    await linkArtifactDependencies(artifactDir, stableModules, join(artifactDir, 'hostd', 'packages'), { requireCandidatePackages: false })
    return {
      id,
      artifactDir,
      releaseId: identity.releaseId,
      manifest,
      durationMs: (request.now ?? Date.now)() - started,
      logTail: Object.freeze(built.log),
    }
  } catch (error) {
    await removeLinkedTree(artifactDir)
    if (error instanceof BuildError) throw error
    throw new BuildError(
      'build-failed',
      `cannot assemble artifact from ${worktree}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

