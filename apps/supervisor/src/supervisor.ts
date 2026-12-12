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

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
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
import { buildFullArtifact, buildShellArtifact, buildWorldArtifact, BuildError, defaultBuildCommand, DEFAULT_BUILD_OUTPUT, DEFAULT_BUILD_TIMEOUT_MS, runChildProcess } from './build.ts'
import type { BuildArtifactResult } from './build.ts'
import { RolloutError, syncRepoWorkingTree } from './rollout.ts'
import type { RolloutResult, RolloutRelease, RolloutStep } from './rollout.ts'
import { defaultKeepGate, KeepGateError } from './gate.ts'
import type { GateCheck, KeepGate } from './gate.ts'
import { SourceError, changedPathsBetween, commitPaths, commitWorktree, headCommit, landCommit, requireClean, revertCommit, worktreeChanges } from './gitrepo.ts'
import type { LandedCommit } from './gitrepo.ts'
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
  /**
   * keep 前的门槛；缺省 {@link defaultKeepGate}。
   *
   * 换清单不改 keep 事务：事务只认「过 / 没过 + 哪一条没过」。
   */
  readonly keepGate?: KeepGate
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
  /**
   * 这份 artifact 构建自哪个提交。
   *
   * keep 靠它把源码落回 live 仓库；不给就表示候选没有源码来源，keep 时必须拒绝
   * 而不是只切指针。
   */
  readonly commit: string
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
  /** 从候选 worktree 构建 artifact；kind 缺省按提交改到的路径分类。 */
  buildFromWorktree(selector: string, kind?: 'shell' | 'world' | 'full'): Promise<BuildArtifactResult>
  /**
   * 把 live repo 的当前工作区发布成 current release：一个提交、一份 artifact、
   * 一次 keep。
   */
  rolloutFromRepo(request: { readonly repo: string; readonly home: string }): Promise<RolloutResult>
  /**
   * agent 自动自我修改：worktree → 子 agent → 提交 → 构建 → 候选。
   *
   * 只有源码改动（docs/tests/scripts）时没有 artifact 可发布，直接落回源码，
   * 返回 kind='source' 且不带候选。
   */
  selfModify(request: {
    readonly instruction: string
    readonly label?: string
    readonly provider?: string
    readonly model?: string
  }): Promise<{
    worktree: { id: string; branch: string; path: string }
    commit: string
    kind: 'world' | 'shell' | 'full' | 'source'
    paths: readonly string[]
    build?: BuildArtifactResult
    candidate?: CandidateRef
    selection: { provider?: string; model?: string }
  }>
  /** keep：门槛 → 源码落回 → 切到候选 release 并用 live home 启动新 current。 */
  keepCandidate(): Promise<{ readonly current: WorldRef; readonly previous: WorldRef | null; readonly checks: readonly GateCheck[] }>
  /** 取消候选：停候选 hostd、删 scratch home。 */
  cancelCandidate(): Promise<void>
  /** 切回 previous 的 release，并把 current 的那条提交 revert 掉。 */
  rollback(): Promise<{ readonly current: WorldRef; readonly previous: WorldRef | null; readonly commit: string }>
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
  const keepGate = options.keepGate ?? defaultKeepGate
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
    // 内容身份没变，来源提交也还是那个：`describeRelease()` 只读 artifact 的字节，
    // 它不知道这份内容来自哪个提交。丢掉它会让重启一次就失去 self-modify 的源码
    // 对齐依据与 rollback 的回退提交。
    return world.sourceCommit === undefined ? current : { ...current, sourceCommit: world.sourceCommit }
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
      && (error.code === 'self-modify-failed' || error.code === 'self-modify-no-change')) {
      return { status: 500, body: { error: { code: error.code, message: error.message } } }
    }
    if (error instanceof SupervisorError && error.code === 'self-modify-timeout') {
      return { status: 503, body: { error: { code: error.code, message: error.message } } }
    }
    if (error instanceof KeepGateError) {
      // 门槛拒绝不是内部故障：候选还在，current 没动，调用方可以修完再来。
      return {
        status: 409,
        body: { error: { code: error.code, message: error.message, check: error.check, checks: error.checks } },
      }
    }
    if (error instanceof SourceError) {
      const status = error.code === 'repo-not-git' || error.code === 'source-detached' ? 400 : 409
      return { status, body: { error: { code: error.code, message: error.message } } }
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
   * 从 worktree 选择器解析出条目（id 与路径）。
   * @param selector - worktree id 或路径。
   * @returns 条目。
   */
  const worktreeEntry = async (selector: string): Promise<{ id: string; path: string }> => {
    const entries = await listWorktrees(home)
    const byId = entries.find((entry) => entry.id === selector)
    if (byId !== undefined) {
      if (!byId.present) throw new BuildError('worktree-not-found', `worktree ${selector} is registered but its directory is missing`)
      return { id: byId.id, path: byId.path }
    }
    const path = await resolveWorktree(selector)
    return { id: basename(path), path }
  }

  /**
   * 按一次提交改到的路径判断要构建什么。
   *
   * 世界是 `apps/hostd` 与 `packages`，壳是 `apps/studio`，其余（docs、tests、
   * scripts、根配置）都算源码——它们不改变运行产物，但属于「自己」，一样要落回。
   * @param paths - 提交改到的相对路径。
   * @returns 构建类别与源码路径。
   */
  const classifyPaths = (paths: readonly string[]): { kind: 'world' | 'shell' | 'full' | 'source'; source: string[] } => {
    let world = false
    let shell = false
    const source: string[] = []
    for (const path of paths) {
      if (path.startsWith('apps/studio/')) shell = true
      else if (path.startsWith('apps/hostd/') || path.startsWith('packages/')) world = true
      else source.push(path)
    }
    const kind = world && shell ? 'full' : world ? 'world' : shell ? 'shell' : 'source'
    return { kind, source }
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
   * 在候选 worktree 里把改动提交掉；已经干净时用当前 HEAD。
   *
   * 提交发生在 worktree 的 scratch 分支上：live 仓库的分支一点没动，worktree 坏了
   * 删掉就没了。真正「成为自己」是 keep 里的落回。
   * @param entry - 候选 worktree。
   * @param subject - 提交标题。
   * @returns 提交 sha。
   */
  const commitWorktreeIfDirty = async (
    entry: { readonly id: string; readonly path: string },
    subject: string,
  ): Promise<string> => {
    const changes = await worktreeChanges(entry.path)
    if (changes.length === 0) return await headCommit(entry.path)
    const committed = await commitWorktree({
      worktree: entry.path,
      subject,
      body: `candidate ${entry.id}\n\nsupervisor self-modify commit; the artifact for this keep is built from this commit.`,
    })
    return committed.commit
  }

  /**
   * 要求 live 源码与 current 对齐。
   *
   * current 的来源提交已知时，HEAD 必须就是它：不一致说明源码里已经有 current
   * 之外的提交，再自我修改会把那些改动静默带进新 world。
   */
  const assertSourceAtCurrent = async (): Promise<void> => {
    const current = state.current
    if (current === null) throw new SupervisorError('no-current', 'supervisor has no current world')
    if (current.sourceCommit === undefined) return
    const head = await headCommit(repo)
    if (head !== current.sourceCommit) {
      throw new SourceError(
        'source-moved',
        `${repo} HEAD is ${head.slice(0, 8)} but current was built from ${current.sourceCommit.slice(0, 8)}; commit, discard or publish (rollout) the difference before modifying this project again`,
      )
    }
  }

  /**
   * agent 自动自我修改入口：建 worktree → 子 agent → 提交 → 按提交构建 → 候选。
   *
   * 提交改到的路径决定构建什么：世界、壳、两者（同一份 artifact），或什么都不建
   * （docs/tests/scripts 只落回源码）。
   * @param request - instruction 与可选 label。
   * @returns worktree、提交、构建与候选。
   */
  const selfModify = async (request: {
    readonly instruction: string
    readonly label?: string
    readonly provider?: string
    readonly model?: string
  }): Promise<{
    worktree: { id: string; branch: string; path: string }
    commit: string
    kind: 'world' | 'shell' | 'full' | 'source'
    paths: readonly string[]
    build?: BuildArtifactResult
    candidate?: CandidateRef
    selection: { provider?: string; model?: string }
  }> => {
    if (closed) throw new SupervisorError('shutting-down', 'supervisor is shutting down')
    if (state.candidate !== undefined) {
      throw new SupervisorError('candidate-exists', `candidate ${state.candidate.id} is already preparing; keep or cancel it first`)
    }
    if (state.current === null) throw new SupervisorError('no-current', 'supervisor has no current world')
    await requireClean(repo, 'self_modify cuts its candidate worktree from HEAD, so uncommitted changes would be silently left out')
    await assertSourceAtCurrent()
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
    const subject = `self_modify: ${request.instruction.split(/\r?\n/)[0]!.trim().slice(0, 72)}`
    let commit: string
    try {
      commit = await commitWorktreeIfDirty(entry, subject)
    } catch (error) {
      if (error instanceof SourceError && error.code === 'no-changes') {
        await journal({ at: Date.now(), action: 'self-modify', outcome: 'failed', error: `self-modify-no-change: worktree ${entry.id}` })
        throw new SupervisorError('self-modify-no-change', `child agent made no file changes; worktree ${entry.id}`)
      }
      throw error
    }
    const paths = await commitPaths(entry.path, commit)
    const { kind } = classifyPaths(paths)
    if (kind === 'source') {
      // 只有源码改动（docs/tests/scripts）：没有运行产物可发布，落回就是全部。
      const landed = await landCommit({ repo, commit })
      await journal({ at: Date.now(), action: 'source', outcome: 'switched', commit: landed.commit })
      await journal({ at: Date.now(), action: 'self-modify', outcome: 'switched', commit: landed.commit })
      return { worktree: entry, commit: landed.commit, kind, paths, selection }
    }
    const built = await buildFromWorktree(entry.id, kind)
    const candidate = kind === 'shell'
      ? await createShellCandidate({ from: built.artifactDir, commit })
      : await createCandidate({ from: built.artifactDir, commit })
    await journal({ at: Date.now(), action: 'self-modify', outcome: 'switched', to: `${kind}:${candidate.id}` })
    return { worktree: entry, commit, kind, paths, build: built, candidate, selection }
  }

  /**
   * 在候选 worktree 里构建 artifact；调用方必须已经持有串行链。
   * @param selector - worktree id 或路径。
   * @param kind - 'shell' 构建 Studio 壳；'world' 只构建 hostd；'full' 一次构建 hostd 与壳。
   * @returns 构建结果。
   */
  const buildArtifact = async (
    selector: string,
    kind: 'shell' | 'world' | 'full' = 'shell',
  ): Promise<BuildArtifactResult> => {
    if (closed) throw new SupervisorError('shutting-down', 'supervisor is shutting down')
    const currentWorld = state.current
    if (currentWorld === null) throw new SupervisorError('no-current', 'supervisor has no current world to compare against')
    const worktree = await resolveWorktree(selector)
    const shared = {
      home,
      worktree,
      currentArtifact: currentWorld.directory,
      artifactRoot: releaseRoot,
      command: buildCommand,
      output: buildOutput,
      timeoutMs: buildTimeoutMs,
      nodeModulesSource,
    }
    let built: BuildArtifactResult
    try {
      if (kind === 'full') {
        built = await buildFullArtifact({
          ...shared,
          ...(hostdCheckCommand === undefined ? {} : { checkCommand: hostdCheckCommand }),
        })
      } else if (kind === 'world') {
        built = await buildWorldArtifact({
          ...shared,
          ...(hostdCheckCommand === undefined ? {} : { checkCommand: hostdCheckCommand }),
        })
      } else {
        built = await buildShellArtifact(shared)
      }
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
   * @param kind - 'shell' 构建 Studio 壳；'world' 只构建 hostd；'full' 一次构建 hostd 与壳。
   * @returns 构建结果。
   */
  const buildFromWorktree = async (selector: string, kind: 'shell' | 'world' | 'full' = 'shell'): Promise<BuildArtifactResult> =>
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
      commit: request.commit,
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
      commit: request.commit,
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
   * 保留候选；调用方必须已经持有串行链。
   *
   * 顺序固定为：门槛 → 源码落回 → 切指针 → 启动。任何一步失败都回到原样：源码没
   * 落回就不切指针；落了回但指针没切成，就把那条提交 revert 掉。
   * @returns 切换后的 current 与 previous，以及门槛跑过的检查。
   */
  const keepCandidateNow = async (): Promise<{
    current: WorldRef
    previous: WorldRef | null
    checks: readonly GateCheck[]
  }> => {
    if (closed) throw new SupervisorError('shutting-down', 'supervisor is shutting down')
    const candidate = state.candidate
    if (candidate === undefined) throw new SupervisorError('no-candidate', 'no candidate is preparing')
    const oldCurrent = state.current
    if (oldCurrent === null) throw new SupervisorError('no-current', 'supervisor has no current world')
    const commit = candidate.commit
    if (commit === undefined) {
      throw new SupervisorError(
        'no-source',
        `candidate ${candidate.id} was staged from an artifact and has no source commit; keep would change what runs without changing the project, so it is refused`,
      )
    }
    if (candidate.kind === 'shell') await assertShellOnly(candidate.release.directory, oldCurrent.directory)
    let checks: readonly GateCheck[]
    try {
      checks = await keepGate({
        home,
        repo,
        nodeModulesSource,
        nodeExecutable,
        candidate,
        current: oldCurrent,
        candidateHome: join(candidateRoot, candidate.id, 'home'),
        typesTimeoutMs: buildTimeoutMs ?? 180_000,
      })
    } catch (error) {
      await journal({
        at: Date.now(),
        action: 'keep',
        outcome: 'failed',
        from: oldCurrent.releaseId,
        to: candidate.release.releaseId,
        error: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
    let landed: LandedCommit
    try {
      landed = await landCommit({ repo, commit })
    } catch (error) {
      await journal({
        at: Date.now(),
        action: 'keep',
        outcome: 'failed',
        from: oldCurrent.releaseId,
        to: candidate.release.releaseId,
        error: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
    await journal({ at: Date.now(), action: 'source', outcome: 'switched', commit: landed.commit })
    const oldPrevious = state.previous
    const nextWorld: WorldRef = { ...candidate.release, sourceCommit: landed.commit }

    /**
     * 把已经落回的提交退回去；指针未切时用它撤掉半截状态。
     * @returns 失败说明；成功时 undefined。
     */
    const undoSource = async (): Promise<string | undefined> => {
      // 落回方式是 already 时源码在 keep 之前就已经在这个提交上：撤掉它等于删掉
      // 一条不是 keep 写的提交，所以什么都不做。
      if (landed.mode === 'already') return undefined
      try {
        const reverted = await revertCommit({ repo, commit: landed.commit })
        await journal({ at: Date.now(), action: 'source', outcome: 'switched', commit: reverted })
        return undefined
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    }

    if (candidate.kind === 'shell') {
      // B：只换 artifact 的壳，home 不动；hostd 不重启，对话/数据原样。
      if (!(await probeHealth(hostdUrl))) {
        const undone = await undoSource()
        throw new SupervisorError(
          'boot-failed',
          `current hostd is not healthy; shell keep refused and its commit was ${undone === undefined ? 'reverted' : `left in place because reverting also failed: ${undone}`}`,
        )
      }
      await closePreviewShell()
      const switched: SupervisorState = { ...state, current: nextWorld, previous: oldCurrent, candidate: undefined }
      try {
        await writeSupervisorState(home, switched)
      } catch (error) {
        const undone = await undoSource()
        throw new SupervisorError(
          'state-invalid',
          `cannot write the new current pointer (${error instanceof Error ? error.message : String(error)}); source ${undone === undefined ? 'was reverted' : `could not be reverted: ${undone}`}`,
        )
      }
      state = switched
      await journal({ at: Date.now(), action: 'keep', outcome: 'switched', from: oldCurrent.releaseId, to: nextWorld.releaseId })
      return { current: nextWorld, previous: oldCurrent, checks }
    }

    await closePreviewShell()
    await stopCandidateHostd()
    await stopHostd()
    const switched: SupervisorState = { ...state, current: nextWorld, previous: oldCurrent, candidate: undefined }
    try {
      await writeSupervisorState(home, switched)
    } catch (error) {
      const undone = await undoSource()
      try {
        await boot({ hostdEntry: oldCurrent.hostdEntry, home, releaseId: oldCurrent.releaseId, port: hostdPort, url: hostdUrl, role: 'current' })
      } catch (restartError) {
        throw new SupervisorError(
          'boot-failed',
          `cannot write the new current pointer (${error instanceof Error ? error.message : String(error)}) and the previous world could not be restarted (${restartError instanceof Error ? restartError.message : String(restartError)}); source ${undone === undefined ? 'was reverted' : `could not be reverted: ${undone}`}`,
        )
      }
      throw new SupervisorError(
        'state-invalid',
        `cannot write the new current pointer (${error instanceof Error ? error.message : String(error)}); source ${undone === undefined ? 'was reverted' : `could not be reverted: ${undone}`} and the previous world was restarted`,
      )
    }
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
      return { current: nextWorld, previous: oldCurrent, checks }
    } catch (error) {
      const failure = error instanceof Error ? error.message : String(error)
      await journal({ at: Date.now(), action: 'keep', outcome: 'failed', from: oldCurrent.releaseId, to: nextWorld.releaseId, error: failure })
      const restored: SupervisorState = { ...state, current: oldCurrent, previous: oldPrevious, candidate }
      await writeSupervisorState(home, restored)
      state = restored
      const undone = await undoSource()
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
          `new current failed to boot (${failure}) and the previous world could not be restarted (${restartFailure}); supervisor is not serving a world; source ${undone === undefined ? `commit ${landed.commit.slice(0, 8)} was reverted` : `could not be reverted: ${undone}`}`,
        )
      }
      throw new SupervisorError(
        'boot-failed',
        `new current failed to boot (${failure}); current pointer was restored to ${oldCurrent.releaseId.slice(0, 8)}; source ${undone === undefined ? `commit ${landed.commit.slice(0, 8)} was reverted` : `could not be reverted: ${undone}`}`,
      )
    }
  }

  /**
   * 保留候选：门槛 → 源码落回 → 切 current 指针；world 候选用 live home 启动新 current。
   * @returns 切换后的 current 与 previous，以及门槛跑过的检查。
   */
  const keepCandidate = async (): Promise<{
    current: WorldRef
    previous: WorldRef | null
    checks: readonly GateCheck[]
  }> => await run(async () => await keepCandidateNow())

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
   * 把 live repo 的当前工作区发布成 current：同步 → 一个提交 → 按提交改到的路径
   * 构建一份 artifact → 候选 → keep（含源码落回）。
   *
   * 混合改动（世界与壳同时改）只构建一份 artifact：hostd 与壳来自同一个提交，一次
   * 切换同时换掉两者。只有源码改动（docs/tests/scripts）时没有产物可发布，直接落回。
   * 任一步失败都不切换 current，错误里列出已完成的步骤。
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
    const commit = await rolloutStep('commit', completed, async () => {
      const changes = await worktreeChanges(worktree.path)
      if (changes.length === 0) {
        // 工作区没有改动：发布的就是 HEAD 本身（例如直接 git commit 过）。
        return await headCommit(worktree.path)
      }
      const committed = await commitWorktree({
        worktree: worktree.path,
        subject: `rollout: ${String(changes.length)} path(s) from the live working tree`,
        body: 'the supervisor committed the live working tree so the release it publishes can be built from source again.',
      })
      return committed.commit
    })
    const paths = startCurrent.sourceCommit === undefined
      ? await commitPaths(worktree.path, commit)
      : await changedPathsBetween(repo, startCurrent.sourceCommit, commit)
    if (paths.length === 0) {
      throw new SupervisorError('invalid-request', `rollout has nothing to publish: ${repo} HEAD is already what current was built from`)
    }
    const { kind } = classifyPaths(paths)
    if (kind === 'source') {
      const landed = await rolloutStep('source-land', completed, () => landCommit({ repo, commit }))
      await journal({ at: Date.now(), action: 'source', outcome: 'switched', commit: landed.commit })
      return {
        kind,
        commit: landed.commit,
        releases: [],
        current: { ...startCurrent, sourceCommit: landed.commit },
        worktree: { id: worktree.id, path: worktree.path },
      }
    }
    const built = await rolloutStep('build', completed, () => buildArtifact(worktree.id, kind))
    await rolloutStep('candidate', completed, () => kind === 'shell'
      ? createShellCandidateNow({ from: built.artifactDir, commit })
      : createCandidateNow({ from: built.artifactDir, commit }))
    const kept = await rolloutStep('keep', completed, () => keepCandidateNow())
    const releases: RolloutRelease[] = [{ kind, releaseId: built.releaseId, artifactDir: built.artifactDir }]
    return {
      kind,
      commit: kept.current.sourceCommit ?? commit,
      checks: kept.checks,
      releases,
      current: kept.current,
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
   * 切回 previous 的 release，并把 current 那条提交 revert 掉；数据不回滚。
   *
   * 源码先退、指针后切：revert 失败（冲突、源已前进）时什么都不动。指针切了但新
   * current 起不来，就把那条 revert 也退回去，再恢复指针与旧 world。
   * @returns 切换后的 current 与 previous，以及这次 revert 产生的提交。
   */
  const rollback = async (): Promise<{
    current: WorldRef
    previous: WorldRef | null
    commit: string
  }> => await run(async () => {
    if (closed) throw new SupervisorError('shutting-down', 'supervisor is shutting down')
    if (state.candidate !== undefined) {
      throw new SupervisorError('candidate-exists', 'a candidate is preparing; keep or cancel it before rolling back')
    }
    if (state.previous === null) throw new SupervisorError('no-previous', 'no previous world to roll back to')
    const old = state.current
    if (old === null) throw new SupervisorError('no-current', 'supervisor has no current world')
    const target = await verifiedWorld(state.previous)
    let reverted: string
    if (old.sourceCommit === undefined) {
      throw new SupervisorError(
        'no-source',
        `current ${old.releaseId.slice(0, 8)} has no source commit (it was installed, not built here), so there is nothing to revert; rolling the pointer back alone would leave the source ahead of the world`,
      )
    }
    const head = await headCommit(repo)
    if (head !== old.sourceCommit) {
      throw new SourceError(
        'source-moved',
        `${repo} HEAD is ${head.slice(0, 8)} but current was built from ${old.sourceCommit.slice(0, 8)}; rolling back would revert someone else's commit, so commit or discard the difference first`,
      )
    }
    reverted = await revertCommit({ repo, commit: old.sourceCommit })
    await journal({ at: Date.now(), action: 'source', outcome: 'switched', commit: reverted })
    const nextTarget: WorldRef = { ...target, sourceCommit: reverted }
    await stopHostd()
    const swapped: SupervisorState = { ...state, current: nextTarget, previous: old }
    await writeSupervisorState(home, swapped)
    state = swapped
    try {
      await boot({ hostdEntry: nextTarget.hostdEntry, home, releaseId: nextTarget.releaseId, port: hostdPort, url: hostdUrl, role: 'current' })
      await journal({ at: Date.now(), action: 'rollback', outcome: 'switched', from: old.releaseId, to: nextTarget.releaseId })
      return { current: nextTarget, previous: old, commit: reverted }
    } catch (error) {
      const failure = error instanceof Error ? error.message : String(error)
      await journal({ at: Date.now(), action: 'rollback', outcome: 'failed', from: old.releaseId, to: nextTarget.releaseId, error: failure })
      const unswapped: SupervisorState = { ...state, current: old, previous: target }
      await writeSupervisorState(home, unswapped)
      state = unswapped
      let undo: string | undefined
      try {
        await revertCommit({ repo, commit: reverted })
      } catch (undoError) {
        undo = undoError instanceof Error ? undoError.message : String(undoError)
      }
      try {
        await boot({ hostdEntry: old.hostdEntry, home, releaseId: old.releaseId, port: hostdPort, url: hostdUrl, role: 'current' })
      } catch (restartError) {
        const restartFailure = restartError instanceof Error ? restartError.message : String(restartError)
        await journal({ at: Date.now(), action: 'rollback', outcome: 'failed', from: nextTarget.releaseId, to: old.releaseId, error: restartFailure })
        throw new SupervisorError(
          'boot-failed',
          `rollback to ${nextTarget.releaseId.slice(0, 8)} failed (${failure}) and the previous world could not be restarted (${restartFailure}); source ${undo === undefined ? 'was restored' : `could not be restored: ${undo}`}`,
        )
      }
      throw new SupervisorError(
        'boot-failed',
        `rollback to ${nextTarget.releaseId.slice(0, 8)} failed: ${failure}; current pointer was restored to ${old.releaseId.slice(0, 8)} and source ${undo === undefined ? 'was restored' : `could not be restored: ${undo}`}`,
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
        const explicitCommit = typeof body.commit === 'string' && body.commit !== '' ? body.commit : undefined
        if (typeof fromWorktree === 'string' && fromWorktree !== '') {
          const built = await buildFromWorktree(fromWorktree, 'world')
          const commit = explicitCommit ?? await commitWorktreeIfDirty(await worktreeEntry(fromWorktree), 'candidate: staged from a worktree')
          sendJson(response, 200, { build: built, candidate: await createCandidate({ from: built.artifactDir, commit }) })
          return
        }
        if (typeof from !== 'string' || from === '') {
          throw new SupervisorError('invalid-request', 'candidate needs from: <artifact-dir> or fromWorktree: <id|path>')
        }
        if (explicitCommit === undefined) {
          throw new SupervisorError('invalid-request', 'candidate from an artifact needs commit: <sha>; without it keep cannot land the source')
        }
        sendJson(response, 200, { candidate: await createCandidate({ from, commit: explicitCommit }) })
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
          commit: result.commit,
          kind: result.kind,
          paths: result.paths,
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
        const kind = body.kind === 'world' || body.kind === 'full' ? body.kind : 'shell'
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
        const explicitCommit = typeof body.commit === 'string' && body.commit !== '' ? body.commit : undefined
        if (typeof fromWorktree === 'string' && fromWorktree !== '') {
          const built = await buildFromWorktree(fromWorktree, 'shell')
          const commit = explicitCommit ?? await commitWorktreeIfDirty(await worktreeEntry(fromWorktree), 'candidate: staged from a worktree')
          sendJson(response, 200, { build: built, candidate: await createShellCandidate({ from: built.artifactDir, commit }) })
          return
        }
        const from = body.from
        if (typeof from !== 'string' || from === '') {
          throw new SupervisorError('invalid-request', 'candidate-shell needs from: <artifact-dir> or fromWorktree: <id|path>')
        }
        if (explicitCommit === undefined) {
          throw new SupervisorError('invalid-request', 'candidate-shell from an artifact needs commit: <sha>; without it keep cannot land the source')
        }
        sendJson(response, 200, { candidate: await createShellCandidate({ from, commit: explicitCommit }) })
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
  /**
   * 这份 world 从哪个源码提交构建。
   *
   * 从源码装首装时由 bootstrap 自己写：没有它，`self_modify` 与 `rollback` 都无法
   * 判断 live 源码是否还在这个 world 的提交上。外部装入的 artifact 来源未知，
   * 就不填——缺失表示未知，不编一个值。
   */
  readonly sourceCommit?: string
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
    const current: WorldRef = request.sourceCommit === undefined
      ? release
      : { ...release, sourceCommit: request.sourceCommit }
    const state: SupervisorState = {
      format: SUPERVISOR_STATE_FORMAT,
      current,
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

