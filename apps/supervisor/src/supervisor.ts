/**
 * supervisor：独立的 world 监护进程。
 *
 * 它拥有 `state.json` 里的 world 指针：current/previous 各是一份 release
 * artifact；home 只有一个（`<home>`），所有 world 都读写它。candidate 是正在
 * 准备的候选。A（world）候选的完整生命周期：
 *
 * - candidate：用候选 artifact + `<candidateRoot>/<id>/home`（新建空目录，写
 *   home.json 身份）启动候选 hostd → 健康检查 → 起读写 preview；不复制、不冻结
 *   live home；
 * - keep：确认候选健康与身份 → 停候选与旧 current → 原子把 current 指向候选
 *   artifact，旧 release 进 previous → 用 live home 启动新 current；启动失败指针
 *   回 previous 并用 live home 重启旧 release；
 * - cancel：停候选 hostd、删 `<candidateRoot>/<id>`；
 * - rollback：只把指针切回 previous 的 artifact，用 live home 重启 hostd；数据
 *   不随 world 回滚。
 *
 * 重启不丢候选：启动时先恢复 `state.json` 里的 candidate——shell 候选重开只读
 * 预览（指向 current hostd），world 候选校验 artifact 后重建缺失的 scratch home
 * 再 boot 候选 hostd；恢复成功记 `candidate-resume`，失败则清理（停进程、删
 * scratch、清指针）并记 `candidate-recovery-failed`，不留不可用候选。
 *
 * 失败一律明确：候选 boot 失败、schema 不匹配、候选 artifact 内容变化、keep 后
 * 新 current 启动失败都不会留下“半切换”的指针。
 *
 * @module @new-harness/supervisor
 */

import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { stat } from 'node:fs/promises'
import { removeLinkedTree } from './links.ts'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { ensureHomeIdentity, readHomeIdentity } from '@new-harness/home-paths'
import { SUPERVISOR_STATE_FORMAT, SupervisorError, appendJournal, readSupervisorState, writeSupervisorState } from './state.ts'
import type { CandidateRef, JournalEntry, SupervisorState, WorldRef } from './state.ts'
import { acquireSupervisorLock } from './lock.ts'
import type { SupervisorLock } from './lock.ts'
import { describeRelease, scanReleaseRoot, shellDistOf } from './release.ts'
import type { ReleaseRef, ReleaseRootScan } from './release.ts'
import { startPreviewShell } from './preview-shell.ts'
import type { PreviewShell } from './preview-shell.ts'
import { createWorktree, listWorktrees, removeWorktree, WorktreeError } from './worktree.ts'
import { buildShellArtifact, buildWorldArtifact, BuildError, defaultBuildCommand, DEFAULT_BUILD_OUTPUT, DEFAULT_BUILD_TIMEOUT_MS, runChildProcess } from './build.ts'
import type { BuildArtifactResult } from './build.ts'
import { RolloutError, syncRepoWorkingTree } from './rollout.ts'
import type { RolloutResult, RolloutRelease, RolloutStep } from './rollout.ts'
import { readReleaseIdentity } from '../../../packages/release/src/index.ts'

/** 默认 boot 超时：30 秒。 */
export const DEFAULT_BOOT_TIMEOUT_MS = 30_000

/** 默认 hostd 端口。 */
export const DEFAULT_HOSTD_PORT = 4175

/** 默认候选 hostd 端口。 */
export const DEFAULT_CANDIDATE_PORT = 4176

/** 默认 preview-shell 端口。 */
export const DEFAULT_PREVIEW_PORT = 4177

/** 默认控制端口。 */
export const DEFAULT_CONTROL_PORT = 4178

/** hostd 进程的健康状态。 */
export type HostdHealth = 'starting' | 'healthy' | 'failed'

/** 一个正在被监护的 hostd 进程。 */
export interface HostdRuntime {
  /** 进程 id。 */
  readonly pid: number
  /** 健康检查地址。 */
  readonly url: string
  /** 它服务的 release id。 */
  readonly releaseId: string
  /** 它使用的 home 目录。 */
  readonly home: string
  /** 角色：当前 world 或候选。 */
  readonly role: 'current' | 'candidate'
  /** 启动时间（毫秒）。 */
  readonly startedAt: number
  /** 健康状态。 */
  health: HostdHealth
  /** 退出信息；进程还活着时省略。 */
  exit?: { readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly at: number }
  /** 最近一次失败原因；健康时省略。 */
  lastError?: string
  /** 最近若干行输出（用于失败诊断）。 */
  logs: string[]
}

/** supervisor 选项。 */
export interface SupervisorOptions {
  /** 初始 harness home。 */
  readonly home: string
  /** release artifact 根目录。 */
  readonly releaseRoot: string
  /** live 源码仓库（git 工作树）；候选 worktree 从它当前 commit 建出来。 */
  readonly repo?: string
  /** 构建命令 argv；缺省 npm run build:studio。 */
  readonly buildCommand?: readonly string[]
  /** world 构建前检查命令 argv；缺省用稳定 tsx 装载 hostd 入口。 */
  readonly hostdCheckCommand?: readonly string[]
  /** 子 agent 命令模板；缺省用 apps/cli run --cwd {{worktree}} --sandbox windows-low。 */
  readonly selfModifyCommand?: readonly string[]
  /** 子 agent + 构建的超时（毫秒）；缺省 20 分钟。 */
  readonly selfModifyTimeoutMs?: number
  /** 构建产物目录（相对 worktree）；缺省 apps/studio/dist。 */
  readonly buildOutput?: string
  /** 构建超时（毫秒）；缺省 180 秒。 */
  readonly buildTimeoutMs?: number
  /** 当前 hostd 端口。 */
  readonly hostdPort?: number
  /** 候选 hostd 端口；缺省 hostd 端口 + 1。 */
  readonly candidatePort?: number
  /** preview-shell 端口；缺省候选端口 + 1。 */
  readonly previewPort?: number
  /** 控制面端口。 */
  readonly controlPort?: number
  /** 候选 scratch home 的根目录；缺省 `<home 的同级>/<home 名>.candidates`。 */
  readonly candidateRoot?: string
  /** boot 健康检查超时（毫秒）；缺省 30 秒。 */
  readonly bootTimeoutMs?: number
  /** node 解释器；缺省当前进程。 */
  readonly nodeExecutable?: string
  /**
   * 子进程工作目录兼 agent 工作区。
   *
   * 启动 hostd 时写进 argv 的 `--cwd`：release artifact 的 launcher 用
   * `cwd: artifactRoot` 起 hostd（模块解析需要），所以工作区必须显式传，不能靠
   * 继承进程 cwd。缺省 supervisor 自己的 cwd，即启动它的目录。
   */
  readonly cwd?: string
  /** 额外环境变量。 */
  readonly env?: NodeJS.ProcessEnv
}

/** 控制面返回的状态。 */
export interface SupervisorStatus {
  /** supervisor 进程信息。 */
  readonly supervisor: {
    readonly pid: number
    readonly home: string
    /** live home 的身份，来自 `<home>/home.json`。 */
    readonly homeId: string
    readonly releaseRoot: string
    readonly repo: string
    readonly candidateRoot: string
    readonly startedAt: number
    readonly bootTimeoutMs: number
    readonly controlUrl: string
    readonly hostdUrl: string
    readonly candidateUrl: string
    readonly previewUrl: string
  }
  /** world 指针与候选。 */
  readonly state: {
    readonly current: WorldRef | null
    readonly previous: WorldRef | null
    readonly candidate?: CandidateRef
    readonly journal: readonly JournalEntry[]
  }
  /** 当前 hostd。 */
  readonly hostd: HostdRuntime | null
  /** 候选 hostd。 */
  readonly candidateHostd: HostdRuntime | null
  /** release 根里的 artifact。 */
  readonly releases: readonly ReleaseRef[]
  /** 解析失败的 artifact。 */
  readonly releaseErrors: readonly { readonly directory: string; readonly message: string }[]
}

/** 一次候选创建请求。 */
export interface CandidateRequest {
  /** 候选 artifact 目录。 */
  readonly from: string
}

/** 一个运行中的 supervisor。 */
export interface Supervisor {
  /** 控制面地址。 */
  readonly controlUrl: string
  /** hostd 健康检查地址。 */
  readonly hostdUrl: string
  /** 候选 hostd 健康检查地址。 */
  readonly candidateUrl: string
  /** 候选壳 preview-shell 地址。 */
  readonly previewUrl: string
  /** 当前 hostd 进程信息；还没起来时为 null。 */
  hostd(): HostdRuntime | null
  /** 候选 hostd 进程信息；没有候选时为 null。 */
  candidateHostd(): HostdRuntime | null
  /** 读控制面状态。 */
  status(): Promise<SupervisorStatus>
  /** 读 current。 */
  current(): Promise<WorldRef | null>
  /** 读 previous。 */
  previous(): Promise<WorldRef | null>
  /** 读 candidate。 */
  candidate(): Promise<CandidateRef | undefined>
  /** 创建一个 world 候选。 */
  createCandidate(request: CandidateRequest): Promise<CandidateRef>
  /** 创建一个 Studio 壳候选（B：home 不变，preview-shell 只读代理 current hostd）。 */
  createShellCandidate(request: CandidateRequest): Promise<CandidateRef>
  /** 从候选 worktree 构建 artifact；kind 缺省 shell。 */
  buildFromWorktree(selector: string, kind?: 'shell' | 'world'): Promise<BuildArtifactResult>
  /**
   * 把 live repo 的当前工作区发布成 current release：先 world 后 shell，
   * 每一种变更各走 build → candidate → keep。
   */
  rolloutFromRepo(request: { readonly repo: string; readonly home: string }): Promise<RolloutResult>
  /** agent 自动自我修改：worktree → 子 agent → build → candidate。 */
  selfModify(request: {
    readonly instruction: string
    readonly label?: string
    readonly provider?: string
    readonly model?: string
  }): Promise<{
    worktree: { id: string; branch: string; path: string }
    kind: 'shell' | 'world'
    build: BuildArtifactResult
    candidate: CandidateRef
    selection: { provider?: string; model?: string }
  }>
  /** 保留候选：切到候选 release 并用 live home 启动新 current。 */
  keepCandidate(): Promise<{ readonly current: WorldRef; readonly previous: WorldRef | null }>
  /** 取消候选：停候选 hostd、删 scratch home。 */
  cancelCandidate(): Promise<void>
  /** 切回 previous 的 release（artifact 指针；live home 不变）。 */
  rollback(): Promise<{ readonly current: WorldRef; readonly previous: WorldRef | null }>
  /** keep：world keep 由 keepCandidate 承载；这个入口只用于旧控制面语义。 */
  keep(): never
  /** 停 hostd、关控制面、放锁。 */
  shutdown(): Promise<void>
  /** 内部：控制面 server。 */
  readonly controlServer: Server
}

/**
 * 读一个 release 引用对应的 hostd 入口并确认它还存在。
 * @param ref - 引用。
 * @returns 校验后的引用。
 */
async function verifyRelease(ref: ReleaseRef): Promise<ReleaseRef> {
  return await describeRelease(ref.directory)
}

/**
 * 等进程退出；先把信号发出去。
 * @param child - 子进程。
 * @param signal - 先发的信号。
 * @param waitMs - 等待上限。
 * @returns 是否已经退出。
 */
async function stopChild(child: ChildProcess, signal: NodeJS.Signals, waitMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true
  // Windows 上 child.kill 只杀直接子进程；artifact 的 launcher 还会拉起 tsx/hostd，
  // 必须按进程树杀，否则旧 hostd 会继续占着端口和 home。
  if (process.platform === 'win32' && child.pid !== undefined) {
    child.kill(signal)
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    return await new Promise<boolean>((resolvePromise) => {
      const timer = setTimeout(() => resolvePromise(false), waitMs)
      killer.once('exit', () => {
        clearTimeout(timer)
        resolvePromise(true)
      })
      killer.once('error', () => {
        clearTimeout(timer)
        resolvePromise(false)
      })
    })
  }
  child.kill(signal)
  return await new Promise<boolean>((resolvePromise) => {
    const timer = setTimeout(() => resolvePromise(false), waitMs)
    child.once('exit', () => {
      clearTimeout(timer)
      resolvePromise(true)
    })
  })
}

/**
 * 启动 supervisor 并 boot 当前 world。
 *
 * 启动顺序：单实例锁 → 读 state（缺失即失败，先 bootstrap）→ 读 live home 身份 →
 * 校验 release 根 → 恢复上次留下的候选 → boot current（失败回 previous）。成功后
 * 控制面在控制端口上提供 status/current/previous/candidate/keep/cancel/rollback/shutdown。
 * @param options - home、release 根与端口。
 * @returns 运行中的 supervisor。
 */
export async function startSupervisor(options: SupervisorOptions): Promise<Supervisor> {
  const home = resolve(options.home)
  const releaseRoot = resolve(options.releaseRoot)
  const repo = resolve(options.repo ?? process.cwd())
  const buildCommand = options.buildCommand ?? defaultBuildCommand()
  const hostdCheckCommand = options.hostdCheckCommand
  const buildOutput = options.buildOutput ?? DEFAULT_BUILD_OUTPUT
  const buildTimeoutMs = options.buildTimeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS
  const nodeModulesSource = join(repo, 'node_modules')
  const hostdPort = options.hostdPort ?? DEFAULT_HOSTD_PORT
  const candidatePort = options.candidatePort ?? hostdPort + 1
  const previewPort = options.previewPort ?? candidatePort + 1
  const controlPort = options.controlPort ?? DEFAULT_CONTROL_PORT
  const candidateRoot = resolve(options.candidateRoot ?? join(dirname(home), `${basename(home)}.candidates`))
  const bootTimeoutMs = options.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS
  for (const [label, port] of [['hostdPort', hostdPort], ['candidatePort', candidatePort], ['previewPort', previewPort], ['controlPort', controlPort]] as const) {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new SupervisorError('invalid-request', `${label} must be an integer between 1 and 65535`)
    }
  }
  if (new Set([hostdPort, candidatePort, previewPort, controlPort]).size !== 4) {
    throw new SupervisorError('invalid-request', 'hostdPort, candidatePort, previewPort and controlPort must differ')
  }
  const lock: SupervisorLock = await acquireSupervisorLock(home)
  let loaded: SupervisorState | undefined
  let scan: ReleaseRootScan
  let homeId: string
  try {
    loaded = await readSupervisorState(home)
    if (loaded === undefined) {
      throw new SupervisorError('state-missing', `no supervisor state in ${home}; run "bootstrap --from <artifact>" first`)
    }
    if (loaded.current === null) {
      throw new SupervisorError('no-current', 'supervisor state has no current release; bootstrap first')
    }
    // live home 的身份只来自 home.json；home 不是由 createHarness 建的、文件坏掉，
    // 都在启动时明确失败，不编一个 homeId 填进 status。
    const identity = await readHomeIdentity(home)
    if (identity === undefined) {
      throw new SupervisorError('home-missing', `live home ${home} has no home.json identity; create the home through createHarness before starting the supervisor`)
    }
    homeId = identity.homeId
    scan = await scanReleaseRoot(releaseRoot)
  } catch (error) {
    await lock.release()
    throw error
  }
  let state: SupervisorState = loaded

  const startedAt = Date.now()
  const hostdUrl = `http://127.0.0.1:${hostdPort}`
  const candidateUrl = `http://127.0.0.1:${candidatePort}`
  const previewUrl = `http://127.0.0.1:${previewPort}`
  const controlUrl = `http://127.0.0.1:${controlPort}`
  const nodeExecutable = options.nodeExecutable ?? process.execPath
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HARNESS_SUPERVISOR: '1',
    HARNESS_SUPERVISOR_URL: controlUrl,
    ...options.env,
  }
  let runtime: HostdRuntime | null = null
  let candidateRuntime: HostdRuntime | null = null
  let currentChild: ChildProcess | null = null
  let candidateChild: ChildProcess | null = null
  let previewShell: PreviewShell | null = null
  let closed = false
  let chain: Promise<unknown> = Promise.resolve()

  /**
   * 把操作排到链尾，候选/keep/rollback 不交错。
   * @param task - 操作。
   * @returns 操作结果。
   */
  const run = async <T>(task: () => Promise<T>): Promise<T> => {
    const previous = chain
    const next = previous.then(task, task)
    chain = next.catch(() => undefined)
    return await next
  }

  /**
   * 探测一个地址的 /api/status。
   * @param url - 根地址。
   * @returns 健康时为响应体。
   */
  const probe = async (url: string): Promise<Record<string, unknown> | undefined> => {
    try {
      const response = await fetch(`${url}/api/status`, { signal: AbortSignal.timeout(1_000) })
      if (!response.ok) return undefined
      return await response.json() as Record<string, unknown>
    } catch {
      return undefined
    }
  }

  /**
   * 健康检查一个 hostd 地址。
   * @param url - 根地址。
   * @returns 健康时为 true。
   */
  const probeHealth = async (url: string): Promise<boolean> => (await probe(url)) !== undefined

  /**
   * spawn 一个 release 的 hostd 并等它健康。
   * @param target - release 入口 + home + 端口 + 角色。
   * @returns 健康后的运行时信息。
   */
  const boot = async (target: {
    readonly hostdEntry: string
    readonly home: string
    readonly releaseId: string
    readonly port: number
    readonly url: string
    readonly role: 'current' | 'candidate'
  }): Promise<HostdRuntime> => {
    const started = Date.now()
    if (!(await stat(target.home).then((info) => info.isDirectory()).catch(() => false))) {
      throw new SupervisorError('home-missing', `hostd home ${target.home} is not a directory`)
    }
    // artifact launcher 用 artifactRoot 起 hostd（模块解析），工作区只能显式传：
    // 进程 cwd 是装载目录，不是用户项目。
    const workspace = resolve(options.cwd ?? process.cwd())
    const child = spawn(nodeExecutable, [target.hostdEntry, '--home', target.home, '--port', String(target.port), '--cwd', workspace, '--yes'], {
      cwd: workspace,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const logs: string[] = []
    /**
     * 收一行子进程输出。
     * @param chunk - 原始数据。
     */
    const collect = (chunk: Buffer): void => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        if (line.trim() === '') continue
        const prefixed = `[hostd ${target.role} ${target.releaseId.slice(0, 8)}] ${line}`
        logs.push(prefixed)
        if (logs.length > 20) logs.shift()
        process.stderr.write(`${prefixed}\n`)
      }
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    const exitInfo: { code: number | null; signal: NodeJS.Signals | null; at: number } = { code: null, signal: null, at: 0 }
    let exited = false
    child.once('exit', (code, signal) => {
      exited = true
      exitInfo.code = code
      exitInfo.signal = signal
      exitInfo.at = Date.now()
      if (closed) return
      const ended = runtime?.pid === child.pid ? 'current' : candidateRuntime?.pid === child.pid ? 'candidate' : undefined
      if (ended === undefined) return
      const failed: HostdRuntime = {
        ...(ended === 'current' ? runtime! : candidateRuntime!),
        health: 'failed',
        exit: { ...exitInfo },
        lastError: `hostd exited unexpectedly (code ${String(code)})`,
      }
      if (ended === 'current') runtime = failed
      else candidateRuntime = failed
      const entry: JournalEntry = {
        at: Date.now(),
        action: 'hostd-exit',
        outcome: 'failed',
        to: target.releaseId,
        error: `${ended} hostd exited unexpectedly (code ${String(code)})`,
      }
      void appendJournal(home, state!, entry).then((next) => { state = next }).catch((error: unknown) => {
        process.stderr.write(`supervisor: cannot record hostd exit: ${error instanceof Error ? error.message : String(error)}\n`)
      })
    })
    if (target.role === 'current') currentChild = child
    else candidateChild = child
    const bootRuntime: HostdRuntime = {
      pid: child.pid ?? -1,
      url: target.url,
      releaseId: target.releaseId,
      home: target.home,
      role: target.role,
      startedAt: started,
      health: 'starting',
      logs,
    }
    const deadline = started + bootTimeoutMs
    for (;;) {
      if (closed) {
        await stopChild(child, 'SIGTERM', 2_000)
        throw new SupervisorError('shutting-down', 'supervisor is shutting down')
      }
      if (exited) {
        throw new SupervisorError(
          'boot-failed',
          `${target.role} hostd for release ${target.releaseId.slice(0, 8)} exited before becoming healthy (code ${String(exitInfo.code)}); logs: ${logs.slice(-3).join(' | ')}`,
        )
      }
      if (await probeHealth(target.url)) {
        bootRuntime.health = 'healthy'
        if (target.role === 'current') runtime = bootRuntime
        else candidateRuntime = bootRuntime
        return bootRuntime
      }
      if (Date.now() >= deadline) {
        const stopped = await stopChild(child, 'SIGTERM', 2_000)
        if (!stopped) await stopChild(child, 'SIGKILL', 2_000)
        throw new SupervisorError(
          'boot-timeout',
          `${target.role} hostd for release ${target.releaseId.slice(0, 8)} did not become healthy within ${bootTimeoutMs}ms; logs: ${logs.slice(-3).join(' | ')}`,
        )
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100))
    }
  }

  /**
   * 停掉当前 hostd。
   */
  const stopHostd = async (): Promise<void> => {
    const child = currentChild
    currentChild = null
    runtime = null
    if (child === null) return
    const stopped = await stopChild(child, 'SIGTERM', 3_000)
    if (!stopped) await stopChild(child, 'SIGKILL', 3_000)
  }

  /**
   * 停掉候选 hostd。
   */
  const stopCandidateHostd = async (): Promise<void> => {
    const child = candidateChild
    candidateChild = null
    candidateRuntime = null
    if (child === null) return
    const stopped = await stopChild(child, 'SIGTERM', 3_000)
    if (!stopped) await stopChild(child, 'SIGKILL', 3_000)
  }

  /**
   * 写一条 journal 并更新内存状态。
   * @param entry - 记录。
   */
  const journal = async (entry: JournalEntry): Promise<void> => {
    state = await appendJournal(home, state!, entry)
  }

  /**
   * 把 state 里的 release 引用与磁盘内容核对：内容变了就不是同一个 world。
   * @param world - 状态里的 world。
   * @returns 校验过的 world。
   */
  const verifiedWorld = async (world: WorldRef): Promise<WorldRef> => {
    const current = await verifyRelease(world)
    if (current.releaseId !== world.releaseId) {
      throw new SupervisorError(
        'release-invalid',
        `release content at ${world.directory} changed (state says ${world.releaseId.slice(0, 8)}, disk is ${current.releaseId.slice(0, 8)}); refusing to serve a different world`,
      )
    }
    return current
  }

  /**
   * 备好一个候选的 scratch home：`<candidateRoot>/<id>/home`，空目录 + home.json。
   *
   * 已存在时 ensureHomeIdentity 读回原身份，不覆盖；prepare 失败不能留下半建的候选。
   * @param id - 候选 id。
   * @returns scratch home 绝对路径。
   */
  const prepareCandidateHome = async (id: string): Promise<string> => {
    const candidateHome = join(candidateRoot, id, 'home')
    try {
      await ensureHomeIdentity(candidateHome)
    } catch (error) {
      throw new SupervisorError(
        'candidate-home-failed',
        `cannot prepare candidate home ${candidateHome}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    return candidateHome
  }

  /**
   * 删掉候选的整个 scratch 目录：`<candidateRoot>/<id>`。
   * @param id - 候选 id。
   */
  const removeCandidateDir = async (id: string): Promise<void> => {
    await removeLinkedTree(join(candidateRoot, id))
  }

  /**
   * 关掉当前的 preview-shell。
   */
  const closePreviewShell = async (): Promise<void> => {
    const shell = previewShell
    previewShell = null
    if (shell !== null) await shell.close()
  }

  /**
   * 校验候选与 current 只差 shell 内容（B 的 stage 条件）。
   * @param candidateDir - 候选 artifact 目录。
   * @param currentDir - current artifact 目录。
   * @returns 两者的壳目录与入口。
   */
  const assertShellOnly = async (candidateDir: string, currentDir: string): Promise<void> => {
    const next = await readReleaseIdentity(candidateDir)
    const live = await readReleaseIdentity(currentDir)
    const same = (a: string, b: string): boolean => a === b
    if (!same(next.content.hostd, live.content.hostd)) {
      throw new SupervisorError('shell-candidate-invalid', 'a shell candidate may only change the shell part (hostd content differs)')
    }
    if (!same(next.content.schema, live.content.schema)) {
      throw new SupervisorError('shell-candidate-invalid', 'a shell candidate may only change the shell part (schema content differs)')
    }
    if (!same(next.content.bundle, live.content.bundle)) {
      throw new SupervisorError('shell-candidate-invalid', 'a shell candidate may only change the shell part (bundled capabilities differ)')
    }
    if (!same(next.content.buildRuntime, live.content.buildRuntime)) {
      throw new SupervisorError('shell-candidate-invalid', 'a shell candidate may only change the shell part (build runtime differs)')
    }
    if (same(next.releaseId, live.releaseId)) {
      throw new SupervisorError('shell-candidate-invalid', 'the candidate shell content is identical to the live shell; nothing to preview')
    }
  }

  /**
   * 为候选 artifact 的壳启动 preview-shell。
   * @param release - 候选 artifact。
   * @param mode - 只读（B）或读写（A 候选 hostd）。
   * @param hostdTarget - 代理目标 hostd。
   * @returns preview-shell 地址。
   */
  const openPreview = async (
    release: ReleaseRef,
    mode: 'read-only' | 'read-write',
    hostdTarget: string,
  ): Promise<string> => {
    const shell = await shellDistOf(release.directory)
    let preview: PreviewShell
    try {
      preview = await startPreviewShell({ shellDir: shell.dir, entry: shell.entry, hostdUrl: hostdTarget, mode, port: previewPort })
    } catch (error) {
      throw new SupervisorError(
        mode === 'read-only' ? 'shell-candidate-invalid' : 'boot-failed',
        `cannot serve the candidate shell from ${shell.dir}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    previewShell = preview
    const health = await fetch(`${preview.url}/shell-health`, { signal: AbortSignal.timeout(2_000) })
      .then(async (response) => response.ok && (await response.json() as { ok?: unknown }).ok === true)
      .catch(() => false)
    if (!health) {
      await closePreviewShell()
      throw new SupervisorError('candidate-unhealthy', 'candidate shell preview did not become healthy')
    }
    return preview.url
  }

  /**
   * 恢复上次进程留下的候选。
   *
   * shell 候选只重新起只读预览并指向 current hostd；world 候选先校验 artifact
   * 仍在且身份没变，再重建/复用 scratch home 并重新 boot 候选 hostd，最后起读写
   * 预览。任何一步失败都抛错，由启动流程统一清理。
   * @param candidate - 上次持久化的候选。
   * @returns 端口与地址已按本次运行重算的候选引用。
   */
  const resumeCandidate = async (candidate: CandidateRef): Promise<CandidateRef> => {
    if (closed) throw new SupervisorError('shutting-down', 'supervisor is shutting down')
    const release = await describeRelease(candidate.release.directory)
    if (release.releaseId !== candidate.release.releaseId) {
      throw new SupervisorError(
        'candidate-identity-changed',
        `candidate artifact content changed while the supervisor was down (state says ${candidate.release.releaseId.slice(0, 8)}, disk is ${release.releaseId.slice(0, 8)})`,
      )
    }
    if (candidate.kind === 'shell') {
      if (state.current === null) {
        throw new SupervisorError('no-current', 'a shell candidate needs a current world to proxy')
      }
      await assertShellOnly(release.directory, state.current.directory)
      const preview = await openPreview(release, 'read-only', hostdUrl)
      return { ...candidate, release, url: preview, previewUrl: preview, port: previewPort }
    }
    if (state.current !== null && release.schema !== state.current.schema) {
      throw new SupervisorError('schema-mismatch', 'candidate schema no longer matches the live world')
    }
    // scratch home 缺失时重建空目录；候选数据在候选期只属于它自己，不来自 live。
    const candidateHome = await prepareCandidateHome(candidate.id)
    await boot({
      hostdEntry: release.hostdEntry,
      home: candidateHome,
      releaseId: release.releaseId,
      port: candidatePort,
      url: candidateUrl,
      role: 'candidate',
    })
    const preview = await openPreview(release, 'read-write', candidateUrl)
    return { ...candidate, release, url: candidateUrl, previewUrl: preview, port: candidatePort }
  }

  // 启动：boot current；失败回 previous；都失败就明确失败。
  if (state.current === null) throw new SupervisorError('no-current', 'supervisor state has no current release')
  const startWorld: WorldRef = state.current
  try {
    try {
      const world = await verifiedWorld(startWorld)
      await boot({ hostdEntry: world.hostdEntry, home, releaseId: world.releaseId, port: hostdPort, url: hostdUrl, role: 'current' })
      await journal({ at: Date.now(), action: 'boot', outcome: 'switched', to: world.releaseId })
      state = { ...state, current: world }
      await writeSupervisorState(home, state)
    } catch (error) {
      const failure = error instanceof Error ? error.message : String(error)
      await journal({ at: Date.now(), action: 'boot', outcome: 'failed', to: startWorld.releaseId, error: failure })
      if (state.previous === null) throw error
      const failed: WorldRef = startWorld
      const fallback = await verifiedWorld(state.previous)
      state = { ...state, current: fallback, previous: failed }
      await writeSupervisorState(home, state)
      try {
        await boot({ hostdEntry: fallback.hostdEntry, home, releaseId: fallback.releaseId, port: hostdPort, url: hostdUrl, role: 'current' })
        await journal({ at: Date.now(), action: 'fallback', outcome: 'switched', from: failed.releaseId, to: fallback.releaseId })
      } catch (fallbackError) {
        const fallbackFailure = fallbackError instanceof Error ? fallbackError.message : String(fallbackError)
        await journal({ at: Date.now(), action: 'fallback', outcome: 'failed', from: failed.releaseId, to: fallback.releaseId, error: fallbackFailure })
        const restored: SupervisorState = { ...state, current: failed, previous: fallback }
        await writeSupervisorState(home, restored)
        state = restored
        throw new SupervisorError(
          'boot-failed',
          `current world failed (${failure}) and previous also failed (${fallbackFailure}); supervisor is not serving a world`,
        )
      }
    }
  } catch (error) {
    await stopHostd()
    await stopCandidateHostd()
    await lock.release()
    throw error
  }

  // 启动：上次进程留下的候选不丢弃——shell 重新起预览、world 校验 artifact 后
  // 重建 scratch home 并重新 boot 候选 hostd，成功记 candidate-resume。恢复失败
  // 必须明确清理（停进程、删 scratch、清 state）并记 candidate-recovery-failed，
  // 不能悄悄留下不可用的候选。放在 current 起来之后：候选恢复失败只清理候选，
  // 不影响已经在服务的 current。
  if (state.candidate !== undefined) {
    const resumable = state.candidate
    try {
      const resumed = await resumeCandidate(resumable)
      state = { ...state, candidate: resumed }
      await writeSupervisorState(home, state)
      await journal({ at: Date.now(), action: 'candidate-resume', outcome: 'switched', to: resumed.release.releaseId })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      await closePreviewShell().catch((closeError: unknown) => {
        process.stderr.write(`supervisor: closing preview after failed candidate recovery failed: ${closeError instanceof Error ? closeError.message : String(closeError)}\n`)
      })
      await stopCandidateHostd().catch((stopError: unknown) => {
        process.stderr.write(`supervisor: stopping candidate hostd after failed recovery failed: ${stopError instanceof Error ? stopError.message : String(stopError)}\n`)
      })
      await removeCandidateDir(resumable.id).catch((removeError: unknown) => {
        process.stderr.write(`supervisor: cannot remove unrecoverable candidate scratch ${join(candidateRoot, resumable.id)}: ${removeError instanceof Error ? removeError.message : String(removeError)}\n`)
      })
      state = { ...state, candidate: undefined }
      await writeSupervisorState(home, state)
      await journal({ at: Date.now(), action: 'candidate-recovery-failed', outcome: 'failed', to: resumable.release.releaseId, error: reason })
    }
  }

  /**
   * 控制面响应。
   * @param response - 响应。
   * @param status - HTTP 状态。
   * @param payload - JSON 体。
   */
  const sendJson = (response: ServerResponse, status: number, payload: unknown): void => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.byteLength })
    response.end(body)
  }

  /**
   * 读控制面 POST 的 JSON 体。
   * @param request - 请求。
   * @returns 请求体对象。
   */
  const readBody = async (request: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    const text = Buffer.concat(chunks).toString('utf8')
    if (text.trim() === '') return {}
    let value: unknown
    try { value = JSON.parse(text) } catch (error) {
      throw new SupervisorError('invalid-request', `control body is not valid JSON: ${String(error)}`)
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new SupervisorError('invalid-request', 'control body must be a JSON object')
    }
    return value as Record<string, unknown>
  }

  /**
   * 把错误映射成控制面状态码。
   * @param error - 捕获到的值。
   * @returns HTTP 状态与错误体。
   */
  const errorPayload = (error: unknown): { status: number; body: unknown } => {
    if (error instanceof SupervisorError
      && (error.code === 'self-modify-failed' || error.code === 'self-modify-no-change'
        || error.code === 'self-modify-mixed-change' || error.code === 'self-modify-unsupported-change')) {
      return { status: 500, body: { error: { code: error.code, message: error.message } } }
    }
    if (error instanceof SupervisorError && error.code === 'self-modify-timeout') {
      return { status: 503, body: { error: { code: error.code, message: error.message } } }
    }
    if (error instanceof BuildError) {
      const status = error.code === 'worktree-not-found'
        ? 404
        : error.code === 'build-timeout'
          ? 503
          : error.code === 'worktree-outside' || error.code === 'build-invalid-request'
            ? 400
            : 500
      return { status, body: { error: { code: error.code, message: error.message } } }
    }
    if (error instanceof RolloutError) {
      // 步骤名与已完成步骤随错误体返回，调用方能判断失败停在哪、已切到哪个 release。
      return {
        status: 500,
        body: {
          error: {
            code: error.code,
            message: error.message,
            step: error.step,
            completed: error.completed,
          },
        },
      }
    }
    if (error instanceof WorktreeError) {
      const status = error.code === 'worktree-unknown'
        ? 404
        : error.code === 'invalid-id'
          ? 400
          : error.code === 'worktree-conflict'
            ? 409
            : error.code === 'worktree-create-failed' || error.code === 'worktree-remove-failed'
              ? 500
              : 400
      return { status, body: { error: { code: error.code, message: error.message } } }
    }
    if (error instanceof SupervisorError) {
      const httpStatus = error.code === 'no-previous' || error.code === 'no-current' || error.code === 'no-candidate'
        || error.code === 'candidate-exists'
        || error.code === 'candidate-unhealthy' || error.code === 'candidate-identity-changed'
        || error.code === 'shell-candidate-invalid'
        || error.code === 'schema-mismatch'
        ? 409
        : error.code === 'keep-not-implemented'
          ? 501
          : error.code === 'boot-failed' || error.code === 'boot-timeout'
            ? 503
            : error.code === 'candidate-home-failed'
              ? 500
              : error.code === 'shutting-down'
                ? 503
                : 400
      return { status: httpStatus, body: { error: { code: error.code, message: error.message } } }
    }
    return { status: 500, body: { error: { code: 'internal', message: error instanceof Error ? error.message : String(error) } } }
  }

  /**
   * 从 worktree 选择器（id 或候选根内路径）解析绝对路径。
   * @param selector - worktree id 或路径。
   * @returns 绝对路径。
   */
  const resolveWorktree = async (selector: string): Promise<string> => {
    if (selector === '') throw new BuildError('build-invalid-request', 'worktree selector must be non-empty')
    const entries = await listWorktrees(home)
    const byId = entries.find((entry) => entry.id === selector)
    if (byId !== undefined) {
      if (!byId.present) throw new BuildError('worktree-not-found', `worktree ${selector} is registered but its directory is missing`)
      return byId.path
    }
    const candidate = resolve(selector)
    const root = join(home, 'worktrees')
    const rel = relative(root, candidate)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || resolve(root, rel) !== candidate) {
      throw new BuildError('worktree-outside', `build source ${candidate} is not a registered worktree under ${root}`)
    }
    const info = await stat(candidate).then((value) => value.isDirectory()).catch(() => false)
    if (!info) throw new BuildError('worktree-not-found', `build source ${candidate} does not exist`)
    return candidate
  }

  /**
   * 变更分类：只有 apps/studio 是 shell，apps/hostd 与 packages 是 world。
   * @param worktree - 候选 worktree。
   * @returns 分类后的变更路径。
   */
  const changedPaths = async (worktree: string): Promise<{ shell: string[]; world: string[]; other: string[] }> => {
    const { stdout } = await promisify(execFile)('git', ['-C', worktree, 'status', '--porcelain'])
    const shell: string[] = []
    const world: string[] = []
    const other: string[] = []
    for (const line of stdout.split(/\r?\n/)) {
      if (line.trim() === '') continue
      const tail = line.slice(3).trim()
      const path = (tail.includes(' -> ') ? tail.split(' -> ').pop()! : tail).replaceAll('\\', '/')
      if (path.startsWith('apps/studio/')) shell.push(path)
      else if (path.startsWith('apps/hostd/') || path.startsWith('packages/')) world.push(path)
      else other.push(path)
    }
    return { shell, world, other }
  }

  /**
   * 起子 agent：在候选 worktree 里跑模型循环，沙箱固定 windows-low。
   * @param entry - 候选 worktree。
   * @param instruction - 任务描述。
   * @returns 子进程输出与退出。
   */
  const runChildAgent = async (
    entry: { readonly id: string; readonly path: string },
    instruction: string,
    selection: { readonly provider?: string; readonly model?: string },
  ): Promise<{ code: number | null; output: string; timedOut: boolean }> => {
    const template = options.selfModifyCommand ?? [
      nodeExecutable,
      join(nodeModulesSource, 'tsx', 'dist', 'cli.mjs'),
      join(repo, 'apps', 'cli', 'src', 'bin.ts'),
      'run',
      '{{instruction}}',
      '--cwd',
      '{{worktree}}',
      '--sandbox',
      'windows-low',
      '--home',
      '{{home}}',
      '{{provider-args}}',
      '{{model-args}}',
      '--yes',
    ]
    const childInstruction = `${instruction}\n\nRules: edit only files under the candidate worktree. Do not run build, test, npm or git commands; the supervisor builds after you exit. Do not write live.`
    const command: string[] = []
    for (const token of template) {
      if (token === '{{provider-args}}') {
        if (selection.provider !== undefined) command.push('--provider', selection.provider)
        continue
      }
      if (token === '{{model-args}}') {
        if (selection.model !== undefined) command.push('--model', selection.model)
        continue
      }
      command.push(token
        .replaceAll('{{worktree}}', entry.path)
        .replaceAll('{{instruction}}', childInstruction)
        .replaceAll('{{home}}', home)
        .replaceAll('{{repo}}', repo)
        .replaceAll('{{id}}', entry.id)
        .replaceAll('{{provider}}', selection.provider ?? '')
        .replaceAll('{{model}}', selection.model ?? ''))
    }
    return await runChildProcess(entry.path, command, options.selfModifyTimeoutMs ?? 20 * 60_000, {
      ...process.env,
      HARNESS_SUPERVISOR_URL: controlUrl,
      SELF_MODIFY_WORKTREE: entry.path,
      SELF_MODIFY_INSTRUCTION: instruction,
      SELF_MODIFY_HOME: home,
      SELF_MODIFY_REPO: repo,
      SELF_MODIFY_ID: entry.id,
    }, { shell: false })
  }

  /**
   * agent 自动自我修改入口：建 worktree → 子 agent → build → candidate。
   * @param request - instruction 与可选 label。
   * @returns worktree、构建与候选。
   */
  const selfModify = async (request: {
    readonly instruction: string
    readonly label?: string
    readonly provider?: string
    readonly model?: string
  }): Promise<{
    worktree: { id: string; branch: string; path: string }
    kind: 'shell' | 'world'
    build: BuildArtifactResult
    candidate: CandidateRef
    selection: { provider?: string; model?: string }
  }> => {
    if (closed) throw new SupervisorError('shutting-down', 'supervisor is shutting down')
    if (state.candidate !== undefined) {
      throw new SupervisorError('candidate-exists', `candidate ${state.candidate.id} is already preparing; keep or cancel it first`)
    }
    if (state.current === null) throw new SupervisorError('no-current', 'supervisor has no current world')
    const id = `self-${randomUUID().slice(0, 8)}`
    const entry = await createWorktree({ home, repo, id })
    const selection = {
      ...(request.provider === undefined ? {} : { provider: request.provider }),
      ...(request.model === undefined ? {} : { model: request.model }),
    }
    const child = await runChildAgent(entry, request.instruction, selection)
    if (child.timedOut) {
      await journal({ at: Date.now(), action: 'self-modify', outcome: 'failed', error: `self-modify-timeout: worktree ${entry.id}` })
      throw new SupervisorError(
        'self-modify-timeout',
        `child agent for worktree ${entry.id} did not finish in time; last output: ${child.output.split(/\r?\n/).filter((line) => line.trim() !== '').slice(-8).join(' | ')}`,
      )
    }
    if (child.code !== 0) {
      await journal({ at: Date.now(), action: 'self-modify', outcome: 'failed', error: `self-modify-failed: worktree ${entry.id}` })
      throw new SupervisorError(
        'self-modify-failed',
        `child agent for worktree ${entry.id} failed with exit ${String(child.code)}; last output: ${child.output.split(/\r?\n/).filter((line) => line.trim() !== '').slice(-10).join(' | ')}`,
      )
    }
    const changes = await changedPaths(entry.path)
    if (changes.other.length > 0) {
      throw new SupervisorError(
        'self-modify-unsupported-change',
        `child agent changed paths that are neither shell nor world: ${changes.other.slice(0, 8).join(', ')}; worktree ${entry.id}`,
      )
    }
    if (changes.shell.length === 0 && changes.world.length === 0) {
      throw new SupervisorError('self-modify-no-change', `child agent made no file changes; worktree ${entry.id}`)
    }
    if (changes.shell.length > 0 && changes.world.length > 0) {
      throw new SupervisorError(
        'self-modify-mixed-change',
        `child agent changed both shell and world files; split into two self_modify calls; worktree ${entry.id}`,
      )
    }
    const kind: 'shell' | 'world' = changes.world.length > 0 ? 'world' : 'shell'
    const built = await (kind === 'world' ? buildFromWorktree(entry.id, 'world') : buildFromWorktree(entry.id, 'shell'))
    const candidate = kind === 'world'
      ? await createCandidate({ from: built.artifactDir })
      : await createShellCandidate({ from: built.artifactDir })
    await journal({ at: Date.now(), action: 'self-modify', outcome: 'switched', to: `${kind}:${candidate.id}` })
    return { worktree: entry, kind, build: built, candidate, selection }
  }

  /**
   * 在候选 worktree 里构建 artifact；调用方必须已经持有串行链。
   * @param selector - worktree id 或路径。
   * @param kind - 'shell' 构建 Studio 壳；'world' 构建 hostd 源码 artifact。
   * @param options - `allowSameHostd`：world 内容与 current 相同时返回结果而不是失败。
   * @returns 构建结果。
   */
  const buildArtifact = async (
    selector: string,
    kind: 'shell' | 'world' = 'shell',
    options?: { readonly allowSameHostd?: boolean },
  ): Promise<BuildArtifactResult> => {
    if (closed) throw new SupervisorError('shutting-down', 'supervisor is shutting down')
    const currentWorld = state.current
    if (currentWorld === null) throw new SupervisorError('no-current', 'supervisor has no current world to compare against')
    const worktree = await resolveWorktree(selector)
    let built: BuildArtifactResult
    try {
      built = kind === 'world'
        ? await buildWorldArtifact({
          home,
          worktree,
          currentArtifact: currentWorld.directory,
          artifactRoot: releaseRoot,
          ...(hostdCheckCommand === undefined ? {} : { checkCommand: hostdCheckCommand }),
          timeoutMs: buildTimeoutMs,
          nodeModulesSource,
          ...(options?.allowSameHostd === true ? { allowSameHostd: true } : {}),
        })
        : await buildShellArtifact({
          home,
          worktree,
          currentArtifact: currentWorld.directory,
          artifactRoot: releaseRoot,
          command: buildCommand,
          output: buildOutput,
          timeoutMs: buildTimeoutMs,
          nodeModulesSource,
        })
    } catch (error) {
      if (error instanceof BuildError) {
        await journal({ at: Date.now(), action: 'build', outcome: 'failed', error: `${error.code}: ${error.message}` })
      }
      throw error
    }
    await journal({ at: Date.now(), action: 'build', outcome: 'switched', to: built.releaseId })
    return built
  }

  /**
   * 在候选 worktree 里构建 artifact。
   * @param selector - worktree id 或路径。
   * @param kind - 'shell' 构建 Studio 壳；'world' 构建 hostd 源码 artifact。
   * @returns 构建结果。
   */
  const buildFromWorktree = async (selector: string, kind: 'shell' | 'world' = 'shell'): Promise<BuildArtifactResult> =>
    await run(async () => await buildArtifact(selector, kind))

  /**
   * 创建一个 Studio 壳候选；调用方必须已经持有串行链。
   * @param request - 候选 artifact。
   * @returns 候选引用。
   */
  const createShellCandidateNow = async (request: CandidateRequest): Promise<CandidateRef> => {
    if (closed) throw new SupervisorError('shutting-down', 'supervisor is shutting down')
    if (state.candidate !== undefined) {
      throw new SupervisorError('candidate-exists', `candidate ${state.candidate.id} is already preparing; keep or cancel it first`)
    }
    if (state.current === null) throw new SupervisorError('no-current', 'supervisor has no current world')
    const release = await describeRelease(request.from)
    const inside = relative(releaseRoot, release.directory)
    if (inside === '' || inside.startsWith('..') || resolve(releaseRoot, inside) !== release.directory) {
      throw new SupervisorError('release-invalid', `candidate artifact ${release.directory} is not inside release root ${releaseRoot}`)
    }
    await assertShellOnly(release.directory, state.current.directory)
    // B 不碰 home：候选页只拿到只读代理，写由 preview-shell 直接 403。
    const url = await openPreview(release, 'read-only', hostdUrl)
    const candidateRef: CandidateRef = {
      id: randomUUID(),
      kind: 'shell',
      release,
      url,
      previewUrl: url,
      port: previewPort,
      createdAt: Date.now(),
    }
    state = { ...state, candidate: candidateRef }
    await writeSupervisorState(home, state)
    await journal({ at: Date.now(), action: 'candidate', outcome: 'switched', to: release.releaseId })
    return candidateRef
  }

  /**
   * 创建一个 Studio 壳候选（B：只换 artifact 的壳，hostd/home 不动）。
   * @param request - 候选 artifact。
   * @returns 候选引用。
   */
  const createShellCandidate = async (request: CandidateRequest): Promise<CandidateRef> =>
    await run(async () => await createShellCandidateNow(request))

  /**
   * 创建一个 world 候选；调用方必须已经持有串行链。候选 hostd 跑在空的 scratch home 上，不复制、不冻结 live。
   * @param request - 候选 artifact。
   * @returns 候选引用。
   */
  const createCandidateNow = async (request: CandidateRequest): Promise<CandidateRef> => {
    if (closed) throw new SupervisorError('shutting-down', 'supervisor is shutting down')
    if (state.candidate !== undefined) {
      throw new SupervisorError('candidate-exists', `candidate ${state.candidate.id} is already preparing; keep or cancel it first`)
    }
    if (state.current === null) throw new SupervisorError('no-current', 'supervisor has no current world')
    const release = await describeRelease(request.from)
    const inside = relative(releaseRoot, release.directory)
    if (inside === '' || inside.startsWith('..') || resolve(releaseRoot, inside) !== release.directory) {
      throw new SupervisorError('release-invalid', `candidate artifact ${release.directory} is not inside release root ${releaseRoot}`)
    }
    if (release.schema !== state.current.schema) {
      throw new SupervisorError(
        'schema-mismatch',
        `candidate schema ${release.schema.slice(0, 12)} differs from live schema ${state.current.schema.slice(0, 12)}; schema migration is not part of this supervisor`,
      )
    }
    const id = randomUUID()
    let preview: string
    try {
      const candidateHome = await prepareCandidateHome(id)
      await boot({
        hostdEntry: release.hostdEntry,
        home: candidateHome,
        releaseId: release.releaseId,
        port: candidatePort,
        url: candidateUrl,
        role: 'candidate',
      })
      // A 候选壳连候选 hostd（读写），候选 hostd 只写自己的空 scratch home。
      preview = await openPreview(release, 'read-write', candidateUrl)
    } catch (error) {
      await closePreviewShell().catch((closeError: unknown) => {
        process.stderr.write(`supervisor: closing preview after failed candidate failed: ${closeError instanceof Error ? closeError.message : String(closeError)}\n`)
      })
      await stopCandidateHostd().catch((stopError: unknown) => {
        process.stderr.write(`supervisor: stopping candidate hostd after failed candidate failed: ${stopError instanceof Error ? stopError.message : String(stopError)}\n`)
      })
      await removeCandidateDir(id).catch((removeError: unknown) => {
        process.stderr.write(`supervisor: cannot remove failed candidate scratch ${join(candidateRoot, id)}: ${removeError instanceof Error ? removeError.message : String(removeError)}\n`)
      })
      throw error
    }
    const candidateRef: CandidateRef = {
      id,
      kind: 'world',
      release,
      url: candidateUrl,
      previewUrl: preview,
      port: candidatePort,
      createdAt: Date.now(),
    }
    state = { ...state, candidate: candidateRef }
    await writeSupervisorState(home, state)
    await journal({ at: Date.now(), action: 'candidate', outcome: 'switched', to: release.releaseId })
    return candidateRef
  }

  /**
   * 创建一个 world 候选：候选 hostd 跑在空的 scratch home 上，不复制、不冻结 live。
   * @param request - 候选 artifact。
   * @returns 候选引用。
   */
  const createCandidate = async (request: CandidateRequest): Promise<CandidateRef> =>
    await run(async () => await createCandidateNow(request))

  /**
   * 保留候选；调用方必须已经持有串行链。切 current 到候选 artifact；world 候选用 live home 启动新 current。
   * @returns 切换后的 current 与 previous。
   */
  const keepCandidateNow = async (): Promise<{ current: WorldRef; previous: WorldRef | null }> => {
    if (closed) throw new SupervisorError('shutting-down', 'supervisor is shutting down')
    const candidate = state.candidate
    if (candidate === undefined) throw new SupervisorError('no-candidate', 'no candidate is preparing')
    if (state.current === null) throw new SupervisorError('no-current', 'supervisor has no current world')
    if (candidate.kind === 'shell') {
      // B：只换 artifact 的壳，home 不动；hostd 不重启，对话/数据原样。
      const healthy = await fetch(`${candidate.previewUrl}/shell-health`, { signal: AbortSignal.timeout(2_000) })
        .then(async (response) => response.ok && (await response.json() as { ok?: unknown }).ok === true)
        .catch(() => false)
      if (!healthy) {
        throw new SupervisorError('candidate-unhealthy', 'candidate shell preview is not healthy; keep refused')
      }
      const identity = await describeRelease(candidate.release.directory)
      if (identity.releaseId !== candidate.release.releaseId) {
        throw new SupervisorError('candidate-identity-changed', 'candidate artifact content changed after it was staged; keep refused')
      }
      await assertShellOnly(candidate.release.directory, state.current.directory)
      if (!(await probeHealth(hostdUrl))) {
        throw new SupervisorError('boot-failed', 'current hostd is not healthy; shell keep refused')
      }
      await closePreviewShell()
      const oldCurrent = state.current
      const nextWorld: WorldRef = candidate.release
      const switched: SupervisorState = { ...state, current: nextWorld, previous: oldCurrent, candidate: undefined }
      await writeSupervisorState(home, switched)
      state = switched
      await journal({ at: Date.now(), action: 'keep', outcome: 'switched', from: oldCurrent.releaseId, to: nextWorld.releaseId })
      return { current: nextWorld, previous: oldCurrent }
    }
    if (!(await probeHealth(candidate.url))) {
      throw new SupervisorError('candidate-unhealthy', `candidate hostd at ${candidate.url} is not healthy; keep refused`)
    }
    const identity = await describeRelease(candidate.release.directory)
    if (identity.releaseId !== candidate.release.releaseId) {
      throw new SupervisorError('candidate-identity-changed', 'candidate artifact content changed after it was staged; keep refused')
    }
    if (candidate.release.schema !== state.current.schema) {
      throw new SupervisorError('schema-mismatch', 'candidate schema no longer matches the live world; keep refused')
    }
    const oldCurrent = state.current
    const oldPrevious = state.previous
    const nextWorld: WorldRef = candidate.release
    await closePreviewShell()
    await stopCandidateHostd()
    await stopHostd()
    const switched: SupervisorState = { ...state, current: nextWorld, previous: oldCurrent, candidate: undefined }
    await writeSupervisorState(home, switched)
    state = switched
    try {
      // 数据始终留在 live home：新 current 用同一个 home 启动。
      await boot({
        hostdEntry: nextWorld.hostdEntry,
        home,
        releaseId: nextWorld.releaseId,
        port: hostdPort,
        url: hostdUrl,
        role: 'current',
      })
      await removeCandidateDir(candidate.id).catch((removeError: unknown) => {
        process.stderr.write(`supervisor: cannot remove promoted candidate scratch ${join(candidateRoot, candidate.id)}: ${removeError instanceof Error ? removeError.message : String(removeError)}\n`)
      })
      await journal({ at: Date.now(), action: 'keep', outcome: 'switched', from: oldCurrent.releaseId, to: nextWorld.releaseId })
      return { current: nextWorld, previous: oldCurrent }
    } catch (error) {
      const failure = error instanceof Error ? error.message : String(error)
      await journal({ at: Date.now(), action: 'keep', outcome: 'failed', from: oldCurrent.releaseId, to: nextWorld.releaseId, error: failure })
      const restored: SupervisorState = { ...state, current: oldCurrent, previous: oldPrevious, candidate }
      await writeSupervisorState(home, restored)
      state = restored
      try {
        await boot({
          hostdEntry: oldCurrent.hostdEntry,
          home,
          releaseId: oldCurrent.releaseId,
          port: hostdPort,
          url: hostdUrl,
          role: 'current',
        })
      } catch (restartError) {
        const restartFailure = restartError instanceof Error ? restartError.message : String(restartError)
        await journal({ at: Date.now(), action: 'keep', outcome: 'failed', from: nextWorld.releaseId, to: oldCurrent.releaseId, error: restartFailure })
        throw new SupervisorError(
          'boot-failed',
          `new current failed to boot (${failure}) and the previous world could not be restarted (${restartFailure}); supervisor is not serving a world`,
        )
      }
      throw new SupervisorError(
        'boot-failed',
        `new current failed to boot (${failure}); current pointer was restored to ${oldCurrent.releaseId.slice(0, 8)}`,
      )
    }
  }

  /**
   * 保留候选：切 current 到候选 artifact；world 候选用 live home 启动新 current。
   * @returns 切换后的 current 与 previous。
   */
  const keepCandidate = async (): Promise<{ current: WorldRef; previous: WorldRef | null }> =>
    await run(async () => await keepCandidateNow())

  /**
   * 执行 rollout 的一个步骤；失败时带上步骤名与已完成步骤。
   * @param step - 步骤名。
   * @param completed - 已完成步骤，成功后就地追加。
   * @param task - 步骤动作。
   * @returns 步骤结果。
   */
  const rolloutStep = async <T>(step: RolloutStep, completed: RolloutStep[], task: () => Promise<T>): Promise<T> => {
    try {
      const result = await task()
      completed.push(step)
      return result
    } catch (error) {
      throw error instanceof RolloutError ? error : new RolloutError(step, completed, error)
    }
  }

  /**
   * 把 live repo 的当前工作区发布成 current：先 world 后 shell，每种变更各自
   * build → candidate → keep。
   *
   * 是否发布由构建产物与 current 的内容身份决定：world 构建比较 hostd 内容，
   * shell 构建比较壳内容；相同就不建候选、不切指针。world 在前，所以 world
   * 构建沿用当前壳、shell 构建沿用新 world。
   *
   * 任一步失败都不切换 current（此前已经 keep 的步骤保留，错误里列出已完成的步骤）。
   * @param request - 目标 home 与 repo；必须就是本 supervisor 的 live home/repo。
   * @returns 发布结果。
   */
  const rolloutFromRepo = async (request: { readonly repo: string; readonly home: string }): Promise<RolloutResult> => await run(async () => {
    if (closed) throw new SupervisorError('shutting-down', 'supervisor is shutting down')
    if (state.candidate !== undefined) {
      throw new SupervisorError('candidate-exists', `candidate ${state.candidate.id} is already preparing; keep or cancel it first`)
    }
    const startCurrent = state.current
    if (startCurrent === null) throw new SupervisorError('no-current', 'supervisor has no current world')
    const requestedHome = resolve(request.home)
    if (requestedHome !== home) {
      throw new SupervisorError('invalid-request', `rollout target home ${requestedHome} is not this supervisor's home ${home}`)
    }
    const requestedRepo = resolve(request.repo)
    if (requestedRepo !== repo) {
      throw new SupervisorError('invalid-request', `rollout target repo ${requestedRepo} is not this supervisor's live repo ${repo}`)
    }
    const completed: RolloutStep[] = []
    const worktree = await rolloutStep('worktree', completed, () =>
      createWorktree({ home, repo, id: `rollout-${randomUUID().slice(0, 8)}` }))
    await rolloutStep('sync', completed, () => syncRepoWorkingTree(repo, worktree.path))
    const releases: RolloutRelease[] = []
    let current = startCurrent
    const world = await rolloutStep('world-build', completed, async () => {
      const result = await buildArtifact(worktree.id, 'world', { allowSameHostd: true })
      // hostd 内容与 current 相同：这份构建不是要发布的 world，删掉重复 artifact。
      if (result.sameHostd === true) await removeLinkedTree(result.artifactDir)
      return result
    })
    if (world.sameHostd !== true) {
      await rolloutStep('world-candidate', completed, () => createCandidateNow({ from: world.artifactDir }))
      const kept = await rolloutStep('world-keep', completed, () => keepCandidateNow())
      current = kept.current
      releases.push({ kind: 'world', releaseId: world.releaseId, artifactDir: world.artifactDir })
    }
    const shell = await rolloutStep('shell-build', completed, async () => {
      const result = await buildArtifact(worktree.id, 'shell')
      // 壳内容与 current 相同：不是有效候选，删掉重复 artifact。
      if (result.sameShell) await removeLinkedTree(result.artifactDir)
      return result
    })
    if (!shell.sameShell) {
      await rolloutStep('shell-candidate', completed, () => createShellCandidateNow({ from: shell.artifactDir }))
      const kept = await rolloutStep('shell-keep', completed, () => keepCandidateNow())
      current = kept.current
      releases.push({ kind: 'shell', releaseId: shell.releaseId, artifactDir: shell.artifactDir })
    }
    return {
      shellChanged: releases.some((release) => release.kind === 'shell'),
      worldChanged: releases.some((release) => release.kind === 'world'),
      releases,
      current,
      worktree: { id: worktree.id, path: worktree.path },
    }
  })

  /**
   * 取消候选：停候选 hostd、删整个 scratch 目录；live home 不动。
   */
  const cancelCandidate = async (): Promise<void> => await run(async () => {
    if (closed) throw new SupervisorError('shutting-down', 'supervisor is shutting down')
    const candidate = state.candidate
    if (candidate === undefined) throw new SupervisorError('no-candidate', 'no candidate is preparing')
    await closePreviewShell()
    await stopCandidateHostd()
    await removeCandidateDir(candidate.id)
    state = { ...state, candidate: undefined }
    await writeSupervisorState(home, state)
    await journal({ at: Date.now(), action: 'cancel', outcome: 'switched', to: candidate.release.releaseId })
  })

  /**
   * 切回 previous 的 release：只切 artifact 指针，用 live home 重启 hostd；数据不回滚。
   * @returns 切换后的 current 与 previous。
   */
  const rollback = async (): Promise<{ current: WorldRef; previous: WorldRef | null }> => await run(async () => {
    if (closed) throw new SupervisorError('shutting-down', 'supervisor is shutting down')
    if (state.candidate !== undefined) {
      throw new SupervisorError('candidate-exists', 'a candidate is preparing; keep or cancel it before rolling back')
    }
    if (state.previous === null) throw new SupervisorError('no-previous', 'no previous world to roll back to')
    if (state.current === null) throw new SupervisorError('no-current', 'supervisor has no current world')
    const target = await verifiedWorld(state.previous)
    const old = state.current
    await stopHostd()
    const swapped: SupervisorState = { ...state, current: target, previous: old }
    await writeSupervisorState(home, swapped)
    state = swapped
    try {
      await boot({ hostdEntry: target.hostdEntry, home, releaseId: target.releaseId, port: hostdPort, url: hostdUrl, role: 'current' })
      await journal({ at: Date.now(), action: 'rollback', outcome: 'switched', from: old.releaseId, to: target.releaseId })
      return { current: target, previous: old }
    } catch (error) {
      const failure = error instanceof Error ? error.message : String(error)
      await journal({ at: Date.now(), action: 'rollback', outcome: 'failed', from: old.releaseId, to: target.releaseId, error: failure })
      const reverted: SupervisorState = { ...state, current: old, previous: target }
      await writeSupervisorState(home, reverted)
      state = reverted
      try {
        await boot({ hostdEntry: old.hostdEntry, home, releaseId: old.releaseId, port: hostdPort, url: hostdUrl, role: 'current' })
      } catch (restartError) {
        const restartFailure = restartError instanceof Error ? restartError.message : String(restartError)
        await journal({ at: Date.now(), action: 'rollback', outcome: 'failed', from: target.releaseId, to: old.releaseId, error: restartFailure })
        throw new SupervisorError(
          'boot-failed',
          `rollback to ${target.releaseId.slice(0, 8)} failed (${failure}) and the previous world could not be restarted (${restartFailure})`,
        )
      }
      throw new SupervisorError(
        'boot-failed',
        `rollback to ${target.releaseId.slice(0, 8)} failed: ${failure}; current pointer was restored to ${old.releaseId.slice(0, 8)}`,
      )
    }
  })

  /**
   * 拼当前状态快照。
   * @returns 状态。
   */
  const buildStatus = async (): Promise<SupervisorStatus> => {
    const latest = await readSupervisorState(home)
    if (latest !== undefined) state = latest
    const candidate = state!.candidate
    return {
      supervisor: {
        pid: process.pid,
        home,
        homeId,
        releaseRoot,
        repo,
        candidateRoot,
        startedAt,
        bootTimeoutMs,
        controlUrl,
        hostdUrl,
        candidateUrl,
        previewUrl,
      },
      state: {
        current: state!.current,
        previous: state!.previous,
        ...(candidate === undefined ? {} : { candidate }),
        journal: state!.journal,
      },
      hostd: runtime,
      candidateHostd: candidateRuntime,
      releases: scan.releases,
      releaseErrors: scan.errors,
    }
  }

  /**
   * 控制面 handler。
   * @param request - 请求。
   * @param response - 响应。
   */
  const controlHandler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      const remote = request.socket.remoteAddress ?? ''
      if (!(remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1')) {
        sendJson(response, 403, { error: { code: 'forbidden', message: 'control plane only accepts loopback clients' } })
        return
      }
      const path = new URL(request.url ?? '/', 'http://localhost').pathname
      const method = request.method ?? 'GET'
      if (path === '/status' && method === 'GET') {
        sendJson(response, 200, await buildStatus())
        return
      }
      if (path === '/current' && method === 'GET') {
        sendJson(response, 200, { current: state!.current })
        return
      }
      if (path === '/previous' && method === 'GET') {
        sendJson(response, 200, { previous: state!.previous })
        return
      }
      if (path === '/candidate' && method === 'GET') {
        sendJson(response, 200, { candidate: state!.candidate ?? null, hostd: candidateRuntime })
        return
      }
      if (path === '/candidate' && method === 'POST') {
        const body = await readBody(request)
        const fromWorktree = body.fromWorktree
        const from = body.from
        if (typeof fromWorktree === 'string' && fromWorktree !== '') {
          const built = await buildFromWorktree(fromWorktree, 'world')
          sendJson(response, 200, {
            build: built,
            candidate: await createCandidate({ from: built.artifactDir }),
          })
          return
        }
        if (typeof from !== 'string' || from === '') {
          throw new SupervisorError('invalid-request', 'candidate needs from: <artifact-dir> or fromWorktree: <id|path>')
        }
        sendJson(response, 200, { candidate: await createCandidate({ from }) })
        return
      }
      if (path === '/self-modify' && method === 'POST') {
        const body = await readBody(request)
        const instruction = body.instruction
        if (typeof instruction !== 'string' || instruction.trim() === '') {
          throw new SupervisorError('invalid-request', 'self-modify needs a non-empty instruction')
        }
        const label = typeof body.label === 'string' && body.label !== '' ? body.label : undefined
        const provider = typeof body.provider === 'string' && body.provider !== '' ? body.provider : undefined
        const model = typeof body.model === 'string' && body.model !== '' ? body.model : undefined
        const result = await selfModify({
          instruction: instruction.trim(),
          ...(label === undefined ? {} : { label }),
          ...(provider === undefined ? {} : { provider }),
          ...(model === undefined ? {} : { model }),
        })
        sendJson(response, 200, {
          worktree: { id: result.worktree.id, branch: result.worktree.branch, path: result.worktree.path },
          kind: result.kind,
          build: result.build,
          candidate: result.candidate,
          selection: result.selection,
        })
        return
      }
      if (path === '/rollout' && method === 'POST') {
        const body = await readBody(request)
        const repo = body.repo
        const targetHome = body.home
        if (typeof repo !== 'string' || repo === '') {
          throw new SupervisorError('invalid-request', 'rollout needs repo: <dir>')
        }
        if (typeof targetHome !== 'string' || targetHome === '') {
          throw new SupervisorError('invalid-request', 'rollout needs home: <dir>')
        }
        sendJson(response, 200, await rolloutFromRepo({ repo, home: targetHome }))
        return
      }
      if (path === '/build' && method === 'POST') {
        const body = await readBody(request)
        const fromWorktree = body.fromWorktree
        if (typeof fromWorktree !== 'string' || fromWorktree === '') {
          throw new BuildError('build-invalid-request', 'build needs fromWorktree: <id|path>')
        }
        const kind = body.kind === 'world' ? 'world' : 'shell'
        sendJson(response, 200, { build: await buildFromWorktree(fromWorktree, kind) })
        return
      }
      if (path === '/worktree' && method === 'GET') {
        sendJson(response, 200, { worktrees: await listWorktrees(home) })
        return
      }
      if (path === '/worktree' && method === 'POST') {
        const body = await readBody(request)
        const id = typeof body.id === 'string' && body.id !== '' ? body.id : undefined
        const entry = await createWorktree({ home, repo, ...(id === undefined ? {} : { id }) })
        sendJson(response, 200, {
          worktree: entry,
          session: {
            cwd: entry.path,
            sandbox: 'windows-low',
            // 自我修改会话：cwd 在候选 worktree；低完整性沙箱让它只能写候选，
            // live 文件写入在 OS 层被拒绝。
            command: `npx tsx apps/cli/src/bin.ts chat --cwd "${entry.path}" --sandbox windows-low`,
          },
        })
        return
      }
      if (path === '/worktree/remove' && method === 'POST') {
        const body = await readBody(request)
        const id = body.id
        if (typeof id !== 'string' || id === '') {
          throw new SupervisorError('invalid-request', 'worktree remove needs id')
        }
        sendJson(response, 200, { removed: await removeWorktree({ home, repo, id }) })
        return
      }
      if (path === '/candidate-shell' && method === 'POST') {
        const body = await readBody(request)
        const fromWorktree = body.fromWorktree
        if (typeof fromWorktree === 'string' && fromWorktree !== '') {
          const built = await buildFromWorktree(fromWorktree, 'shell')
          sendJson(response, 200, { build: built, candidate: await createShellCandidate({ from: built.artifactDir }) })
          return
        }
        const from = body.from
        if (typeof from !== 'string' || from === '') {
          throw new SupervisorError('invalid-request', 'candidate-shell needs from: <artifact-dir> or fromWorktree: <id|path>')
        }
        sendJson(response, 200, { candidate: await createShellCandidate({ from }) })
        return
      }
      if (path === '/candidate/keep' && method === 'POST') {
        sendJson(response, 200, await keepCandidate())
        return
      }
      if (path === '/candidate/cancel' && method === 'POST') {
        await cancelCandidate()
        sendJson(response, 200, { cancelled: true })
        return
      }
      if (path === '/rollback' && method === 'POST') {
        sendJson(response, 200, await rollback())
        return
      }
      if (path === '/keep' && method === 'POST') {
        throw new SupervisorError('keep-not-implemented', 'world keep is managed by /candidate/keep; nothing was changed')
      }
      if (path === '/shutdown' && method === 'POST') {
        sendJson(response, 200, { closing: true })
        void shutdown()
        return
      }
      sendJson(response, 404, { error: { code: 'not-found', message: `no control route for ${path}` } })
    } catch (error) {
      const mapped = errorPayload(error)
      sendJson(response, mapped.status, mapped.body)
    }
  }

  /**
   * 停 hostd、关控制面、放锁。
   */
  const shutdown = async (): Promise<void> => {
    if (closed) return
    closed = true
    await run(async () => {
      await closePreviewShell()
      await stopCandidateHostd()
      await stopHostd()
    })
    await new Promise<void>((resolvePromise) => {
      controlServer.close(() => resolvePromise())
      controlServer.closeAllConnections()
    })
    await lock.release()
  }

  const controlServer = createServer((request, response) => {
    void controlHandler(request, response)
  })
  try {
    await new Promise<void>((resolvePromise, reject) => {
      controlServer.once('error', reject)
      controlServer.listen(controlPort, '127.0.0.1', () => resolvePromise())
    })
  } catch (error) {
    // 控制面起不来时不能把 hostd 留在后台：先停它、放锁，再明确失败。
    await stopCandidateHostd()
    await stopHostd()
    await lock.release()
    throw error
  }

  return {
    controlUrl,
    hostdUrl,
    candidateUrl,
    previewUrl,
    hostd: () => runtime,
    candidateHostd: () => candidateRuntime,
    status: buildStatus,
    current: async () => {
      const latest = await readSupervisorState(home)
      if (latest !== undefined) state = latest
      return state.current ?? null
    },
    previous: async () => {
      const latest = await readSupervisorState(home)
      if (latest !== undefined) state = latest
      return state.previous ?? null
    },
    candidate: async () => {
      const latest = await readSupervisorState(home)
      if (latest !== undefined) state = latest
      return state.candidate
    },
    createCandidate,
    createShellCandidate,
    buildFromWorktree,
    rolloutFromRepo,
    selfModify,
    keepCandidate,
    cancelCandidate,
    rollback,
    keep: () => {
      throw new SupervisorError('keep-not-implemented', 'world keep is managed by keepCandidate(); nothing was changed')
    },
    shutdown,
    controlServer,
  }
}

/** bootstrap 请求。 */
export interface BootstrapRequest {
  /** 初始 harness home。 */
  readonly home: string
  /** artifact 目录。 */
  readonly from: string
  /** release 根；只用于校验 artifact 是否在根里。 */
  readonly releaseRoot?: string
}

/**
 * 装第一个 world：写 state.json 的 current 与 journal，不启动 hostd。
 *
 * 已有 state 时拒绝（换 world 走候选/rollback），不覆盖指针。
 * @param request - home 与 artifact。
 * @returns 写入的状态。
 */
export async function bootstrapSupervisor(request: BootstrapRequest): Promise<SupervisorState> {
  const home = resolve(request.home)
  const releaseRoot = request.releaseRoot === undefined ? undefined : resolve(request.releaseRoot)
  const release = await describeRelease(request.from)
  if (releaseRoot !== undefined) {
    const inside = relative(releaseRoot, release.directory)
    if (inside === '' || inside.startsWith('..') || resolve(releaseRoot, inside) !== release.directory) {
      throw new SupervisorError('release-invalid', `artifact ${release.directory} is not inside release root ${releaseRoot}`)
    }
  }
  const homeInfo = await stat(home).then((info) => info.isDirectory()).catch(() => false)
  if (!homeInfo) {
    throw new SupervisorError('home-missing', `initial harness home ${home} is not a directory`)
  }
  // 首装的一个 home 可能还没跑过 harness：bootstrap 是这个 home 的第一个 owner，
  // 身份在这里落盘，之后 serve 才认得出它。
  await ensureHomeIdentity(home)
  const lock = await acquireSupervisorLock(home)
  try {
    const existing = await readSupervisorState(home)
    if (existing !== undefined) {
      throw new SupervisorError('state-exists', `supervisor state already exists in ${home}; refusing to overwrite the world pointer`)
    }
    const state: SupervisorState = {
      format: SUPERVISOR_STATE_FORMAT,
      current: release,
      previous: null,
      journal: Object.freeze([Object.freeze({ at: Date.now(), action: 'bootstrap', outcome: 'switched', to: release.releaseId })]),
    }
    await writeSupervisorState(home, state)
    return state
  } finally {
    await lock.release()
  }
}

export { SupervisorError, appendJournal, readSupervisorState, writeSupervisorState } from './state.ts'
export type { CandidateRef, JournalEntry, SupervisorErrorCode, SupervisorState, WorldRef } from './state.ts'
export { describeRelease, scanReleaseRoot } from './release.ts'
export type { ReleaseRef, ReleaseRootScan } from './release.ts'
export { RolloutError, syncRepoWorkingTree } from './rollout.ts'
export type { RolloutRelease, RolloutResult, RolloutStep } from './rollout.ts'

