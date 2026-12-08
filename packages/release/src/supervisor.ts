/**
 * 壳候选的 host 侧状态机。
 *
 * release 存储只管世界（内容、指针、数据）；这一层管“试一个壳”：候选内容复制进
 * 候选区、跑健康检查、候选客户端接上来、保留则切世界、丢弃则什么都不动。承载
 * 由各个壳自己决定，这里只记事实：
 *
 * - **候选是整壳。** 候选内容是一个完整 release（整壳 + schema + 捆绑能力），
 *   不是单个组件；健康检查跑在整份内容上。
 * - **上一壳保留到保留动作完成。** 候选打开期间世界指针不动，正在跑的壳继续跑
 *   当前 release；`keep()` 切指针之后返回还需要关掉的客户端 id，由介质所有者
 *   执行——关浏览器页、退候选进程、复位终端是壳的事，不是这里的事。
 * - **失败不切世界。** 健康检查失败、候选客户端崩溃、切换被拒绝，指针都保持
 *   原样，候选记录留下失败原因。
 * - **app 不是候选介质。** 这个构建里没有 app 壳的实现物：它的进程模型、权限
 *   模型、能不能关闭/重载都是未知。这里只有 web 与 tui 两种介质，传别的值直接
 *   拒绝，不猜它的语义。
 *
 * 候选记录持久化在 `<root>/shells.json`；接入的客户端只存在于内存——进程重启后
 * 浏览器页可能已经不在，把“还活着”写进磁盘就是假的。重启时未结算的候选按
 * `host-restart` 丢弃，它们指向的 release 与数据都不受影响。
 *
 * @module @new-harness/release/supervisor
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '@new-harness/atomic-write'
import { ReleaseError } from './error.ts'
import { numberAt, objectAt, optionalTextAt, textAt } from './parse.ts'
import { parseHealthReport } from './store.ts'
import type { HealthProbe, HealthReport, ReleaseActor, ReleaseRecord, ReleaseStore, RollbackRequest, RollbackResult } from './store.ts'

/** 候选的介质。没有实现物的介质不在这个联合里。 */
export type ShellMedium = 'web' | 'tui'

/** 候选状态。 */
export type ShellCandidateStatus = 'opening' | 'live' | 'kept' | 'discarded' | 'failed'

/** 一个接入的壳客户端；只在内存里，进程重启即清空。 */
export interface ShellClient {
  /** 客户端标识；由壳生成并在存活期间保持不变。 */
  readonly clientId: string
  /** 介质。 */
  readonly medium: ShellMedium
  /** 接入时世界指向的 release。 */
  readonly releaseId: string
  /** 接入时间（毫秒）。 */
  readonly attachedAt: number
}

/** 一个壳候选。 */
export interface ShellCandidate {
  /** 候选 id。 */
  readonly id: string
  /** 介质。 */
  readonly medium: ShellMedium
  /** 状态。 */
  readonly status: ShellCandidateStatus
  /** 对应的候选内容。 */
  readonly stageId: string
  /** 候选内容 id。 */
  readonly releaseId: string
  /** 谁开的候选。 */
  readonly openedBy: ReleaseActor
  /** 打开时间（毫秒）。 */
  readonly openedAt: number
  /** 候选打开期间世界指向的 release；保留前一直有效。 */
  readonly preservedReleaseId: string
  /** 健康报告。 */
  readonly health: HealthReport
  /** 候选客户端 id；候选客户端上报后才有。 */
  readonly clientId?: string
  /** 结算时间（毫秒）；还是 opening/live 时没有。 */
  readonly settledAt?: number
  /** 结算原因，写给人读。 */
  readonly note?: string
}

/** 打开候选的请求。 */
export interface OpenCandidateRequest {
  /** 介质；只有 web 与 tui。 */
  readonly medium: ShellMedium
  /** 候选目录：含 `release.json` 与三部分内容。 */
  readonly from: string
  /** 提交者；agent 可以提交候选内容。 */
  readonly actor: ReleaseActor
}

/** 候选客户端上报的请求。 */
export interface CandidateReadyRequest {
  /** 候选 id。 */
  readonly candidateId: string
  /** 候选客户端标识。 */
  readonly clientId: string
}

/** 保留候选的请求。 */
export interface KeepCandidateRequest {
  /** 候选 id。 */
  readonly candidateId: string
  /** 只有用户可以保留。 */
  readonly actor: ReleaseActor
}

/** 保留成功的结果。 */
export interface KeepCandidateResult {
  /** 结算后的候选。 */
  readonly candidate: ShellCandidate
  /** 新世界的记录。 */
  readonly promoted: ReleaseRecord
  /** 切世界后还需要关掉的客户端；关掉它们由介质所有者执行。 */
  readonly closeClients: readonly string[]
}

/** 壳接入的请求。 */
export interface AttachShellRequest {
  /** 介质。 */
  readonly medium: ShellMedium
  /** 客户端标识。 */
  readonly clientId: string
}

/** 候选监督器选项。 */
export interface ReleaseSupervisorOptions {
  /** release 存储；候选与切换都走它。 */
  readonly store: ReleaseStore
  /** 运行时健康探针：启动候选壳并真实自检。 */
  readonly probe: HealthProbe
  /** 时钟；缺省 Date.now。 */
  readonly now?: () => number
}

/** 磁盘上的候选状态文件。 */
interface ShellsFile {
  /** 清单版本；只有当前这一版。 */
  readonly schemaVersion: number
  /** 候选记录。 */
  readonly candidates: readonly ShellCandidate[]
}

/** 清单版本。 */
const SHELLS_SCHEMA_VERSION = 1

/** 可以打开的介质；没有实现物的介质不在表里。 */
const MEDIA: readonly ShellMedium[] = Object.freeze(['web', 'tui'])

/**
 * 校验介质。
 *
 * app 没有实现物：它的候选怎么承载、失败后谁复位、能不能关掉都是未知，所以这里
 * 拒绝而不是按 web 的样子猜一个。
 * @param medium - 请求的介质。
 */
function assertMedium(medium: ShellMedium): void {
  if (!MEDIA.includes(medium)) {
    throw new ReleaseError(
      'medium-unsupported',
      `shell medium "${String(medium)}" has no host in this build; web and tui own their candidate carrying, and app has no implementation to carry one`,
    )
  }
}

/**
 * 读候选记录。
 * @param value - 待检查的值。
 * @param where - 出错时点名的位置。
 * @returns 记录。
 */
function parseCandidate(value: unknown, where: string): ShellCandidate {
  const record = objectAt(value, where)
  const medium = record.medium
  if (!MEDIA.includes(medium as ShellMedium)) {
    throw new ReleaseError('store-corrupt', `${where}.medium must be web or tui`)
  }
  const status = record.status
  if (status !== 'opening' && status !== 'live' && status !== 'kept' && status !== 'discarded' && status !== 'failed') {
    throw new ReleaseError('store-corrupt', `${where}.status is not a known candidate status`)
  }
  const openedBy = record.openedBy
  if (openedBy !== 'user' && openedBy !== 'agent' && openedBy !== 'host') {
    throw new ReleaseError('store-corrupt', `${where}.openedBy must be user, agent or host`)
  }
  const clientId = optionalTextAt(record, 'clientId', where)
  const settledAt = record.settledAt === undefined ? undefined : numberAt(record, 'settledAt', where)
  const note = optionalTextAt(record, 'note', where)
  return Object.freeze({
    id: textAt(record, 'id', where),
    medium: medium as ShellMedium,
    status,
    stageId: textAt(record, 'stageId', where),
    releaseId: textAt(record, 'releaseId', where),
    openedBy,
    openedAt: numberAt(record, 'openedAt', where),
    preservedReleaseId: textAt(record, 'preservedReleaseId', where),
    health: parseHealthReport(record.health, `${where}.health`),
    ...(clientId === undefined ? {} : { clientId }),
    ...(settledAt === undefined ? {} : { settledAt }),
    ...(note === undefined ? {} : { note }),
  })
}

/**
 * 壳候选监督器。
 *
 * 写操作串行；壳客户端的存活性由介质报告，这里不猜。
 */
export class ReleaseSupervisor {
  private readonly store: ReleaseStore
  private readonly probe: HealthProbe
  private readonly now: () => number
  private readonly file: string
  private readonly loading: Promise<void>
  private chain: Promise<unknown> = Promise.resolve()
  private candidates: ShellCandidate[] = []
  private readonly clients = new Map<string, ShellClient>()

  /**
   * @param options - 存储、探针与时钟。
   */
  constructor(options: ReleaseSupervisorOptions) {
    this.store = options.store
    this.probe = options.probe
    this.now = options.now ?? Date.now
    this.file = join(options.store.directory, 'shells.json')
    this.loading = this.load()
  }

  /**
   * 读候选状态；缺失视为没有候选，坏文件直接失败。
   */
  private async load(): Promise<void> {
    await mkdir(this.store.directory, { recursive: true })
    let text: string
    try {
      text = await readFile(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new ReleaseError('store-corrupt', `shells.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
    const record = objectAt(parsed, 'shells.json')
    if (record.schemaVersion !== SHELLS_SCHEMA_VERSION) {
      throw new ReleaseError('store-corrupt', `shells.json schemaVersion must be ${SHELLS_SCHEMA_VERSION}`)
    }
    if (!Array.isArray(record.candidates)) {
      throw new ReleaseError('store-corrupt', 'shells.json candidates must be an array')
    }
    this.candidates = record.candidates.map((item, index) => parseCandidate(item, `shells.json.candidates[${index}]`))
  }

  /**
   * 把写操作排到链尾。
   * @param task - 要串行执行的操作。
   * @returns 操作结果。
   */
  private async serialize<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.chain
    const next = previous.then(task, task)
    this.chain = next.catch(() => undefined)
    return await next
  }

  /**
   * 原子写下候选列表。
   * @param next - 下一份候选列表。
   */
  private async persist(next: readonly ShellCandidate[]): Promise<void> {
    const file: ShellsFile = { schemaVersion: SHELLS_SCHEMA_VERSION, candidates: next }
    await writeFileAtomic(this.file, `${JSON.stringify(file, null, 2)}\n`, { permissions: 0o600 })
    this.candidates = [...next]
  }

  /**
   * 替换一条候选并写盘。
   * @param candidate - 下一版记录。
   */
  private async settle(candidate: ShellCandidate): Promise<void> {
    await this.persist(this.candidates.map((item) => (item.id === candidate.id ? candidate : item)))
  }

  /**
   * 按 id 找候选。
   * @param candidateId - 候选 id。
   * @returns 记录；不存在时为 undefined。
   */
  private find(candidateId: string): ShellCandidate | undefined {
    return this.candidates.find((candidate) => candidate.id === candidateId)
  }

  /**
   * 等加载完成；顺手把上次进程留下的未结算候选按 host-restart 丢弃。
   *
   * 候选不是世界：重启后没人认领它，就不能让它假装还开着。世界指针与数据不受
   * 影响。
   * @returns 加载与结算完成。
   */
  async ready(): Promise<void> {
    await this.loading
    const at = this.now()
    let changed = false
    const settled = this.candidates.map((candidate) => {
      if (candidate.status !== 'opening' && candidate.status !== 'live') return candidate
      changed = true
      return Object.freeze({
        ...candidate,
        status: 'discarded' as ShellCandidateStatus,
        settledAt: at,
        note: 'host-restart',
      })
    })
    if (changed) await this.persist(settled)
  }

  /**
   * 全部候选，按打开顺序。
   * @returns 候选。
   */
  async list(): Promise<readonly ShellCandidate[]> {
    await this.loading
    return [...this.candidates]
  }

  /**
   * 当前接入的壳客户端。
   * @returns 客户端。
   */
  async shells(): Promise<readonly ShellClient[]> {
    return [...this.clients.values()]
  }

  /**
   * 壳接入世界；接入时世界必须已经 bootstrap。
   * @param request - 介质与客户端 id。
   * @returns 客户端记录。
   */
  async attach(request: AttachShellRequest): Promise<ShellClient> {
    assertMedium(request.medium)
    if (typeof request.clientId !== 'string' || request.clientId === '') {
      throw new ReleaseError('invalid-request', 'clientId must be a non-empty string')
    }
    const world = await this.store.current()
    if (world === undefined) {
      throw new ReleaseError('world-not-bootstrapped', 'no release is current; a shell cannot attach to a world that was never installed')
    }
    if (this.clients.has(request.clientId)) {
      throw new ReleaseError('shell-already-attached', `client ${request.clientId} is already attached`)
    }
    const client: ShellClient = Object.freeze({
      clientId: request.clientId,
      medium: request.medium,
      releaseId: world.release.releaseId,
      attachedAt: this.now(),
    })
    this.clients.set(client.clientId, client)
    return client
  }

  /**
   * 壳离开；只影响“谁还活着”这份内存事实。
   * @param clientId - 客户端 id。
   * @returns 离开的客户端。
   */
  async detach(clientId: string): Promise<ShellClient> {
    const client = this.clients.get(clientId)
    if (client === undefined) throw new ReleaseError('shell-not-attached', `client ${clientId} is not attached`)
    this.clients.delete(clientId)
    return client
  }

  /**
   * 打开一个壳候选：复制内容、跑健康检查、记下上一壳。
   *
   * 健康检查不通过时置 failed 并报错，世界指针不动。通过时状态是 `opening`，
   * 世界仍然是 `preservedReleaseId`。
   * @param request - 介质、候选目录与 actor。
   * @returns 候选。
   */
  async openCandidate(request: OpenCandidateRequest): Promise<ShellCandidate> {
    assertMedium(request.medium)
    return await this.serialize(async () => {
      const world = await this.store.current()
      if (world === undefined) {
        throw new ReleaseError('world-not-bootstrapped', 'no release is current; there is no shell to try a candidate against')
      }
      const stage = await this.store.stage({ from: request.from, actor: request.actor })
      const health = await this.store.health(stage.stageId, this.probe)
      const at = this.now()
      const candidate: ShellCandidate = Object.freeze({
        id: randomUUID(),
        medium: request.medium,
        status: 'opening',
        stageId: stage.stageId,
        releaseId: stage.releaseId,
        openedBy: request.actor,
        openedAt: at,
        preservedReleaseId: world.release.releaseId,
        health,
      })
      if (!health.structural.ok || health.runtime.status !== 'passed') {
        const failed: ShellCandidate = Object.freeze({
          ...candidate,
          status: 'failed',
          settledAt: this.now(),
          note: `health-check-failed: ${health.runtime.status}${health.runtime.reason === undefined ? '' : ` (${health.runtime.reason})`}`,
        })
        await this.persist([...this.candidates, failed])
        const detail = health.structural.checks
          .filter((check) => !check.ok)
          .map((check) => `${check.name}: ${check.detail}`)
          .join('; ')
        throw new ReleaseError(
          'candidate-unhealthy',
          `shell candidate for ${stage.releaseId} failed its health check (${health.runtime.status}${detail === '' ? '' : `; ${detail}`}); the world stays ${world.release.releaseId}`,
        )
      }
      await this.persist([...this.candidates, candidate])
      return candidate
    })
  }

  /**
   * 候选客户端上报接上；只有 `opening` 的候选能接客户端。
   * @param request - 候选 id 与客户端 id。
   * @returns 候选。
   */
  async candidateReady(request: CandidateReadyRequest): Promise<ShellCandidate> {
    return await this.serialize(async () => {
      const candidate = this.find(request.candidateId)
      if (candidate === undefined) throw new ReleaseError('unknown-candidate', `candidate ${request.candidateId} does not exist`)
      if (candidate.status !== 'opening') {
        throw new ReleaseError('candidate-not-opening', `candidate ${request.candidateId} is ${candidate.status}, not opening`)
      }
      if (typeof request.clientId !== 'string' || request.clientId === '') {
        throw new ReleaseError('invalid-request', 'clientId must be a non-empty string')
      }
      const live: ShellCandidate = Object.freeze({ ...candidate, status: 'live', clientId: request.clientId })
      await this.settle(live)
      return live
    })
  }

  /**
   * 保留候选：切世界，并告诉介质还要关掉哪些客户端。
   *
   * 只有用户能保留；切换被存储拒绝时候选置 failed、世界不动，错误原样抛出。
   * @param request - 候选 id 与 actor。
   * @returns 结算后的候选、新世界、以及要关掉的旧客户端。
   */
  async keep(request: KeepCandidateRequest): Promise<KeepCandidateResult> {
    if (request.actor !== 'user') {
      throw new ReleaseError('keep-requires-user', 'only a user can keep a candidate shell')
    }
    return await this.serialize(async () => {
      const candidate = this.find(request.candidateId)
      if (candidate === undefined) throw new ReleaseError('unknown-candidate', `candidate ${request.candidateId} does not exist`)
      if (candidate.status !== 'live') {
        throw new ReleaseError('candidate-not-live', `candidate ${request.candidateId} is ${candidate.status}, not live`)
      }
      let promoted: ReleaseRecord
      try {
        promoted = await this.store.promote({ stageId: candidate.stageId, actor: request.actor })
      } catch (error) {
        const failure = error instanceof ReleaseError ? error : new ReleaseError('invalid-request', String(error))
        const failed: ShellCandidate = Object.freeze({
          ...candidate,
          status: 'failed',
          settledAt: this.now(),
          note: `keep-rejected: ${failure.code}`,
        })
        await this.settle(failed)
        throw failure
      }
      const kept: ShellCandidate = Object.freeze({ ...candidate, status: 'kept', settledAt: this.now() })
      await this.settle(kept)
      const closeClients = [...this.clients.values()]
        .map((client) => client.clientId)
        .filter((clientId) => clientId !== candidate.clientId)
      return Object.freeze({ candidate: kept, promoted, closeClients: Object.freeze(closeClients) })
    })
  }

  /**
   * 丢弃候选；世界不动。
   * @param candidateId - 候选 id。
   * @param reason - 原因。
   * @returns 结算后的候选。
   */
  async discard(candidateId: string, reason?: string): Promise<ShellCandidate> {
    return await this.serialize(async () => {
      const candidate = this.find(candidateId)
      if (candidate === undefined) throw new ReleaseError('unknown-candidate', `candidate ${candidateId} does not exist`)
      if (candidate.status !== 'opening' && candidate.status !== 'live') {
        throw new ReleaseError('candidate-settled', `candidate ${candidateId} is already ${candidate.status}`)
      }
      const discarded: ShellCandidate = Object.freeze({
        ...candidate,
        status: 'discarded',
        settledAt: this.now(),
        ...(reason === undefined ? {} : { note: reason }),
      })
      await this.settle(discarded)
      return discarded
    })
  }

  /**
   * 候选客户端崩溃或候选被判定失败；世界不动。
   * @param candidateId - 候选 id。
   * @param reason - 失败原因。
   * @returns 结算后的候选。
   */
  async fail(candidateId: string, reason: string): Promise<ShellCandidate> {
    return await this.serialize(async () => {
      const candidate = this.find(candidateId)
      if (candidate === undefined) throw new ReleaseError('unknown-candidate', `candidate ${candidateId} does not exist`)
      if (candidate.status !== 'opening' && candidate.status !== 'live') {
        throw new ReleaseError('candidate-settled', `candidate ${candidateId} is already ${candidate.status}`)
      }
      const failed: ShellCandidate = Object.freeze({
        ...candidate,
        status: 'failed',
        settledAt: this.now(),
        note: reason,
      })
      await this.settle(failed)
      return failed
    })
  }

  /**
   * 回滚世界；候选监督器不额外记账，壳是否重载由介质决定。
   * @param request - 目标、actor 与原因。
   * @returns 存储的回滚结果。
   */
  async rollback(request: RollbackRequest): Promise<RollbackResult> {
    return await this.store.rollback(request)
  }
}

/**
 * 打开一个壳候选监督器并等待加载完成。
 * @param options - 存储、探针与时钟。
 * @returns 已就绪的监督器。
 */
export async function openReleaseSupervisor(options: ReleaseSupervisorOptions): Promise<ReleaseSupervisor> {
  const supervisor = new ReleaseSupervisor(options)
  await supervisor.ready()
  return supervisor
}
