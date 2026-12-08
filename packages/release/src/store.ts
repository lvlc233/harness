/**
 * release 存储：内容身份、候选复制、健康检查、atomic current 指针、回滚与数据
 * 快照。
 *
 * 磁盘布局（都在 `<root>` 下）：
 *
 * - `state.json`：指针、已安装 release、候选、历史。整个文件用原子替换写入，
 *   指针与它的历史记录在同一次替换里生效，所以崩溃不会留下“世界切了但没有记录”
 *   或“记录写了但没切”的半状态。
 * - `releases/<releaseId>/`：已安装的内容，内容寻址，只写一次。
 * - `candidates/<stageId>/`：候选内容的副本，保留下来作为“试过什么”的证据。
 *
 * 切换的顺序固定为：校验 → 落地内容 → 需要时快照旧数据 → 一次原子替换指针。
 * 任何一步失败，指针保持原样；内容若已落地，历史里留下一条 outcome 为 failed
 * 的记录，记录里带错误分类。拒绝（未 bootstrap、没有健康报告、actor 不是用户、
 * 目标不存在）在写任何东西之前失败，因此不产生记录——拒绝不改变世界。
 *
 * settings 不是 release 身份，也不在数据快照范围里：用户改设置不换世界，回滚
 * 也不把设置退回去。
 *
 * @module @new-harness/release/store
 */

import { randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '@new-harness/atomic-write'
import type { DataPlane, DataSnapshot } from './data.ts'
import type { ReleaseContent, ReleaseIdentity, ReleaseManifest } from './identity.ts'
import { readReleaseIdentity, readReleaseManifest } from './identity.ts'
import { numberAt, objectAt, optionalTextAt, textAt } from './parse.ts'
import { ReleaseError } from './error.ts'
import type { ReleaseErrorCode } from './error.ts'

/** 谁在动世界：用户、离线 bootstrap 的 host，或 agent。 */
export type ReleaseActor = 'user' | 'agent' | 'host'

/** 一条健康检查项。 */
export interface HealthCheck {
  /** 检查项名字，稳定英文。 */
  readonly name: string
  /** 是否通过。 */
  readonly ok: boolean
  /** 通过或失败的具体说明。 */
  readonly detail: string
}

/** 结构检查结果：内容本身是否还是它声称的那份。 */
export interface StructuralHealth {
  /** 全部检查通过。 */
  readonly ok: boolean
  /** 逐项结果。 */
  readonly checks: readonly HealthCheck[]
}

/** 运行时健康状态；`not-run` 是“没跑过”，不是通过。 */
export type RuntimeHealthStatus = 'passed' | 'failed' | 'not-run'

/** 运行时健康检查结果。 */
export interface RuntimeHealth {
  /** 运行结果。 */
  readonly status: RuntimeHealthStatus
  /** 逐项结果；`not-run` 时为空。 */
  readonly checks: readonly HealthCheck[]
  /** 为什么没跑或为什么整体失败。 */
  readonly reason?: string
}

/** 一份健康报告；`releaseId` 钉住它评价的是哪份内容。 */
export interface HealthReport {
  /** 被评价的 releaseId。 */
  readonly releaseId: string
  /** 报告时间（毫秒）。 */
  readonly at: number
  /** 结构检查。 */
  readonly structural: StructuralHealth
  /** 运行时检查。 */
  readonly runtime: RuntimeHealth
}

/** 健康检查的目标。 */
export interface ReleaseHealthTarget {
  /** 内容 id。 */
  readonly releaseId: string
  /** 内容目录绝对路径。 */
  readonly directory: string
  /** 三部分内容哈希。 */
  readonly content: ReleaseContent
  /** 声明。 */
  readonly manifest: ReleaseManifest
}

/**
 * 运行时健康检查：由介质所有者执行（启动候选壳、加载候选客户端并真实自检），
 * 返回逐项结果；抛错表示检查本身没跑完，store 记为 failed 而不猜通过。
 */
export type HealthProbe = (target: ReleaseHealthTarget) => Promise<readonly HealthCheck[]>

/** 当前指针。 */
export interface ReleasePointer {
  /** 指向的 release。 */
  readonly releaseId: string
  /** 从什么时候开始生效（毫秒）。 */
  readonly since: number
}

/** 已安装的一个 release。 */
export interface ReleaseRecord {
  /** 内容 id。 */
  readonly releaseId: string
  /** 发布名；来自声明，供人读。 */
  readonly name: string
  /** 三部分内容哈希。 */
  readonly content: ReleaseContent
  /** 安装时间（毫秒）。 */
  readonly installedAt: number
  /** 谁安装的。 */
  readonly actor: ReleaseActor
  /** 安装时的健康报告。 */
  readonly health: HealthReport
}

/** 当前世界：指针 + 它指向的记录。 */
export interface ReleaseWorld {
  /** 指针。 */
  readonly pointer: ReleasePointer
  /** 指针指向的 release。 */
  readonly release: ReleaseRecord
}

/** 一个候选内容的副本。 */
export interface StagedCandidate {
  /** 候选 id；同一份内容可以有多份候选（不同时间、不同来源）。 */
  readonly stageId: string
  /** 内容 id。 */
  readonly releaseId: string
  /** 发布名。 */
  readonly name: string
  /** 三部分内容哈希。 */
  readonly content: ReleaseContent
  /** 复制时间（毫秒）。 */
  readonly stagedAt: number
  /** 谁提交的。 */
  readonly actor: ReleaseActor
  /** 候选目录绝对路径。 */
  readonly directory: string
  /** 最近一次健康报告；没检查过时为 undefined。 */
  readonly health?: HealthReport
}

/** 历史记录里的一条失败事实。 */
export interface HistoryFailure {
  /** 失败分类。 */
  readonly code: ReleaseErrorCode
  /** 给人读的说明。 */
  readonly message: string
}

/** 一次切换的方式。 */
export type HistoryKind = 'bootstrap' | 'promote' | 'rollback'

/** 一次切换的结果。 */
export type HistoryOutcome = 'switched' | 'failed'

/** 一条 release 历史记录；只追加，不覆盖。 */
export interface HistoryEntry {
  /** 记录 id。 */
  readonly id: string
  /** 切换方式。 */
  readonly kind: HistoryKind
  /** 结果。 */
  readonly outcome: HistoryOutcome
  /** 时间（毫秒）。 */
  readonly at: number
  /** 谁发起的。 */
  readonly actor: ReleaseActor
  /** 被换下的 release；bootstrap 时为 null。 */
  readonly from: string | null
  /** 目标 release：成功时是新世界，失败时是打算切过去的世界。 */
  readonly to: string
  /** 用了哪个候选。 */
  readonly stageId?: string
  /** 被换下世界的数据快照；schema 相同时没有。 */
  readonly outgoingSnapshotId?: string
  /** 回滚恢复用的数据快照。 */
  readonly restoredSnapshotId?: string
  /** 失败事实；成功时没有。 */
  readonly error?: HistoryFailure
  /** 原因，写给人读。 */
  readonly reason?: string
}

/** 提交一个候选的请求。 */
export interface StageRequest {
  /** 候选目录：含 `release.json` 与三部分内容。 */
  readonly from: string
  /** 提交者；agent 可以提交候选。 */
  readonly actor: ReleaseActor
}

/** bootstrap 请求：安装第一个 release。 */
export interface BootstrapRequest {
  /** 候选目录：含 `release.json` 与三部分内容。 */
  readonly from: string
  /** 只能是人或离线 host；agent 不能 bootstrap。 */
  readonly actor: ReleaseActor
}

/** 切到候选的请求。 */
export interface PromoteRequest {
  /** 候选 id。 */
  readonly stageId: string
  /** 只能是人或 host；agent 不能切世界。 */
  readonly actor: ReleaseActor
}

/** 回滚请求。 */
export interface RollbackRequest {
  /** 只能是人或 host。 */
  readonly actor: ReleaseActor
  /** 回到哪个 release；缺省回上一世界。 */
  readonly to?: string
  /** 原因，写进历史。 */
  readonly reason?: string
}

/** 一次回滚的结果。 */
export interface RollbackResult {
  /** 回滚后指向的 release。 */
  readonly release: ReleaseRecord
  /** 被换下的 release。 */
  readonly previousReleaseId: string
  /** 恢复用的数据快照；schema 相同时没有。 */
  readonly restoredSnapshotId?: string
  /** 回滚前对被丢弃世界数据做的快照；schema 相同时没有。 */
  readonly outgoingSnapshotId?: string
}

/** release 存储选项。 */
export interface ReleaseStoreOptions {
  /** 数据根目录；`state.json`、`releases/`、`candidates/` 都在它下面。 */
  readonly root: string
  /** 数据面；schema 变更与 schema 变更后的回滚需要它。 */
  readonly data?: DataPlane
  /** 时钟；缺省 Date.now。 */
  readonly now?: () => number
}

/** 磁盘上的候选记录：目录由 stageId 与数据根算出来，不落盘。 */
type StoredCandidate = Omit<StagedCandidate, 'directory'>

/** 磁盘上的状态。 */
interface StoreState {
  /** 清单版本；只有当前这一版。 */
  readonly schemaVersion: number
  /** 当前指针；没 bootstrap 时为 null。 */
  readonly pointer: ReleasePointer | null
  /** 已安装的 release。 */
  readonly releases: readonly ReleaseRecord[]
  /** 候选副本。 */
  readonly stages: readonly StoredCandidate[]
  /** 历史。 */
  readonly entries: readonly HistoryEntry[]
}

/** 清单版本。 */
const STATE_SCHEMA_VERSION = 1

/**
 * 读三部分内容哈希。
 * @param value - 待检查的值。
 * @param where - 出错时点名的位置。
 * @returns 内容哈希。
 */
function parseContent(value: unknown, where: string): ReleaseContent {
  const record = objectAt(value, where)
  return Object.freeze({
    hostd: textAt(record, 'hostd', where),
    shell: textAt(record, 'shell', where),
    schema: textAt(record, 'schema', where),
    bundle: textAt(record, 'bundle', where),
    buildRuntime: textAt(record, 'buildRuntime', where),
  })
}

/**
 * 读健康检查项数组。
 * @param value - 待检查的值。
 * @param where - 出错时点名的位置。
 * @returns 检查项。
 */
function parseChecks(value: unknown, where: string): readonly HealthCheck[] {
  if (!Array.isArray(value)) throw new ReleaseError('store-corrupt', `${where} must be an array`)
  return value.map((item, index) => {
    const record = objectAt(item, `${where}[${index}]`)
    const ok = record.ok
    if (typeof ok !== 'boolean') throw new ReleaseError('store-corrupt', `${where}[${index}].ok must be a boolean`)
    return Object.freeze({ name: textAt(record, 'name', `${where}[${index}]`), ok, detail: textAt(record, 'detail', `${where}[${index}]`) })
  })
}

/**
 * 读一份健康报告；supervisor 也从这里读，坏报告只有一种判法。
 * @param value - 待检查的值。
 * @param where - 出错时点名的位置。
 * @returns 健康报告。
 */
export function parseHealthReport(value: unknown, where: string): HealthReport {
  const record = objectAt(value, where)
  const structural = objectAt(record.structural, `${where}.structural`)
  const runtime = objectAt(record.runtime, `${where}.runtime`)
  const status = runtime.status
  if (status !== 'passed' && status !== 'failed' && status !== 'not-run') {
    throw new ReleaseError('store-corrupt', `${where}.runtime.status must be passed, failed or not-run`)
  }
  const structuralOk = structural.ok
  if (typeof structuralOk !== 'boolean') throw new ReleaseError('store-corrupt', `${where}.structural.ok must be a boolean`)
  const reason = optionalTextAt(runtime, 'reason', `${where}.runtime`)
  return Object.freeze({
    releaseId: textAt(record, 'releaseId', where),
    at: numberAt(record, 'at', where),
    structural: Object.freeze({ ok: structuralOk, checks: parseChecks(structural.checks, `${where}.structural.checks`) }),
    runtime: Object.freeze({
      status,
      checks: parseChecks(runtime.checks, `${where}.runtime.checks`),
      ...(reason === undefined ? {} : { reason }),
    }),
  })
}

/**
 * 读一条已安装 release 记录。
 * @param value - 待检查的值。
 * @param where - 出错时点名的位置。
 * @returns 记录。
 */
function parseRelease(value: unknown, where: string): ReleaseRecord {
  const record = objectAt(value, where)
  const actor = record.actor
  if (actor !== 'user' && actor !== 'agent' && actor !== 'host') {
    throw new ReleaseError('store-corrupt', `${where}.actor must be user, agent or host`)
  }
  return Object.freeze({
    releaseId: textAt(record, 'releaseId', where),
    name: textAt(record, 'name', where),
    content: parseContent(record.content, `${where}.content`),
    installedAt: numberAt(record, 'installedAt', where),
    actor,
    health: parseHealthReport(record.health, `${where}.health`),
  })
}

/**
 * 读一条候选记录。
 * @param value - 待检查的值。
 * @param where - 出错时点名的位置。
 * @returns 记录。
 */
function parseCandidate(value: unknown, where: string): StoredCandidate {
  const record = objectAt(value, where)
  const actor = record.actor
  if (actor !== 'user' && actor !== 'agent' && actor !== 'host') {
    throw new ReleaseError('store-corrupt', `${where}.actor must be user, agent or host`)
  }
  const health = record.health === undefined ? undefined : parseHealthReport(record.health, `${where}.health`)
  return Object.freeze({
    stageId: textAt(record, 'stageId', where),
    releaseId: textAt(record, 'releaseId', where),
    name: textAt(record, 'name', where),
    content: parseContent(record.content, `${where}.content`),
    stagedAt: numberAt(record, 'stagedAt', where),
    actor,
    ...(health === undefined ? {} : { health }),
  })
}

/**
 * 读一条历史记录。
 * @param value - 待检查的值。
 * @param where - 出错时点名的位置。
 * @returns 记录。
 */
function parseEntry(value: unknown, where: string): HistoryEntry {
  const record = objectAt(value, where)
  const kind = record.kind
  if (kind !== 'bootstrap' && kind !== 'promote' && kind !== 'rollback') {
    throw new ReleaseError('store-corrupt', `${where}.kind must be bootstrap, promote or rollback`)
  }
  const outcome = record.outcome
  if (outcome !== 'switched' && outcome !== 'failed') {
    throw new ReleaseError('store-corrupt', `${where}.outcome must be switched or failed`)
  }
  const actor = record.actor
  if (actor !== 'user' && actor !== 'agent' && actor !== 'host') {
    throw new ReleaseError('store-corrupt', `${where}.actor must be user, agent or host`)
  }
  const from = record.from
  if (from !== null && typeof from !== 'string') throw new ReleaseError('store-corrupt', `${where}.from must be a string or null`)
  let error: HistoryFailure | undefined
  if (record.error !== undefined) {
    const failure = objectAt(record.error, `${where}.error`)
    error = Object.freeze({
      code: textAt(failure, 'code', `${where}.error`) as ReleaseErrorCode,
      message: textAt(failure, 'message', `${where}.error`),
    })
  }
  const stageId = optionalTextAt(record, 'stageId', where)
  const outgoingSnapshotId = optionalTextAt(record, 'outgoingSnapshotId', where)
  const restoredSnapshotId = optionalTextAt(record, 'restoredSnapshotId', where)
  const reason = optionalTextAt(record, 'reason', where)
  return Object.freeze({
    id: textAt(record, 'id', where),
    kind,
    outcome,
    at: numberAt(record, 'at', where),
    actor,
    from,
    to: textAt(record, 'to', where),
    ...(stageId === undefined ? {} : { stageId }),
    ...(outgoingSnapshotId === undefined ? {} : { outgoingSnapshotId }),
    ...(restoredSnapshotId === undefined ? {} : { restoredSnapshotId }),
    ...(reason === undefined ? {} : { reason }),
    ...(error === undefined ? {} : { error }),
  })
}

/**
 * 结构检查：声明可读、三部分内容存在、入口文件存在、内容哈希仍是声称的那份。
 * @param directory - 内容目录。
 * @param expectedId - 期望的 releaseId；没有期望时只算不比对。
 * @returns 结构检查结果与算出的身份。
 */
async function inspect(
  directory: string,
  expectedId: string | undefined,
): Promise<{ structural: StructuralHealth; identity: ReleaseIdentity | undefined }> {
  const checks: HealthCheck[] = []
  let manifest: ReleaseManifest
  try {
    manifest = await readReleaseManifest(directory)
    checks.push({
      name: 'manifest',
      ok: true,
      detail: `release.json declares shell "${manifest.shell}", schema "${manifest.schema}" and ${manifest.bundle.length} bundled director${manifest.bundle.length === 1 ? 'y' : 'ies'}`,
    })
  } catch (error) {
    checks.push({ name: 'manifest', ok: false, detail: error instanceof Error ? error.message : String(error) })
    return { structural: { ok: false, checks }, identity: undefined }
  }
  let entryOk = true
  try {
    const info = await stat(join(directory, manifest.shell, manifest.entry))
    entryOk = info.isFile()
  } catch {
    entryOk = false
  }
  checks.push({
    name: 'entry',
    ok: entryOk,
    detail: entryOk
      ? `shell entry ${manifest.shell}/${manifest.entry} exists`
      : `shell entry ${manifest.shell}/${manifest.entry} is missing`,
  })
  let identity: ReleaseIdentity | undefined
  try {
    identity = await readReleaseIdentity(directory)
    checks.push({
      name: 'identity',
      ok: expectedId === undefined || identity.releaseId === expectedId,
      detail:
        expectedId === undefined
          ? `content hashes to ${identity.releaseId}`
          : identity.releaseId === expectedId
            ? `content hashes to the recorded release ${expectedId}`
            : `content hashes to ${identity.releaseId}, but the record names ${expectedId}`,
    })
  } catch (error) {
    checks.push({ name: 'identity', ok: false, detail: error instanceof Error ? error.message : String(error) })
  }
  return { structural: { ok: checks.every((check) => check.ok), checks }, identity }
}

/**
 * 跑一次健康检查：结构检查 + 注入的运行时探针。
 *
 * 探针抛错记为 failed（原因写进报告），不当作通过；结构检查不过时不跑探针，
 * 报告写 `not-run` 与原因。
 * @param target - 检查目标。
 * @param probe - 运行时探针。
 * @param now - 时钟。
 * @returns 健康报告。
 */
async function runHealth(target: ReleaseHealthTarget, probe: HealthProbe, now: () => number): Promise<HealthReport> {
  const inspection = await inspect(target.directory, target.releaseId)
  if (!inspection.structural.ok) {
    return Object.freeze({
      releaseId: target.releaseId,
      at: now(),
      structural: inspection.structural,
      runtime: Object.freeze({ status: 'not-run', checks: Object.freeze([]), reason: 'structural-check-failed' }),
    })
  }
  let runtime: RuntimeHealth
  try {
    const checks = await probe(target)
    const passed = checks.every((check) => check.ok)
    runtime = Object.freeze({
      status: passed ? 'passed' : 'failed',
      checks,
      ...(passed ? {} : { reason: 'probe-reported-a-failure' }),
    })
  } catch (error) {
    runtime = Object.freeze({
      status: 'failed',
      checks: Object.freeze([]),
      reason: error instanceof Error ? error.message : String(error),
    })
  }
  return Object.freeze({
    releaseId: target.releaseId,
    at: now(),
    structural: inspection.structural,
    runtime,
  })
}

/**
 * 一份健康报告能否支撑切换：结构通过且运行时真的跑过并通过。
 * @param report - 健康报告。
 * @returns 可以切换时为 true。
 */
function healthAllowsSwitch(report: HealthReport | undefined): boolean {
  if (report === undefined) return false
  return report.structural.ok && report.runtime.status === 'passed'
}

/**
 * 把健康报告说清楚，用于错误信息。
 * @param report - 健康报告；可能不存在。
 * @returns 一句话。
 */
function describeHealth(report: HealthReport | undefined): string {
  if (report === undefined) return 'no health report'
  const structural = report.structural.ok
    ? 'structural ok'
    : `structural failed (${report.structural.checks.filter((check) => !check.ok).map((check) => check.name).join(', ')})`
  const runtime =
    report.runtime.status === 'passed'
      ? 'runtime passed'
      : `${report.runtime.status}${report.runtime.reason === undefined ? '' : `: ${report.runtime.reason}`}`
  return `${structural}; ${runtime}`
}

/**
 * 把候选去掉算出来的目录，得到落盘形状。
 * @param candidate - 带目录的候选。
 * @returns 磁盘记录。
 */
function storedCandidate(candidate: StagedCandidate): StoredCandidate {
  const { stageId, releaseId, name, content, stagedAt, actor, health } = candidate
  return Object.freeze({
    stageId,
    releaseId,
    name,
    content,
    stagedAt,
    actor,
    ...(health === undefined ? {} : { health }),
  })
}

/**
 * release 存储。
 *
 * 同一实例内的写操作串行；跨进程并发不是本 store 的承诺——世界指针只有一个写者，
 * 由宿主保证。
 */
export class ReleaseStore {
  /** 数据根目录；`state.json`、`releases/`、`candidates/` 是它的子路径。 */
  readonly directory: string
  private readonly file: string
  private readonly data: DataPlane | undefined
  private readonly now: () => number
  private readonly loading: Promise<void>
  private chain: Promise<unknown> = Promise.resolve()
  private state: StoreState

  /**
   * @param options - 数据根、可选数据面与时钟。
   */
  constructor(options: ReleaseStoreOptions) {
    if (typeof options.root !== 'string' || options.root === '') throw new ReleaseError('invalid-request', 'root must be a non-empty path')
    this.directory = options.root
    this.file = join(options.root, 'state.json')
    this.data = options.data
    this.now = options.now ?? Date.now
    this.state = { schemaVersion: STATE_SCHEMA_VERSION, pointer: null, releases: [], stages: [], entries: [] }
    this.loading = this.load()
  }

  /**
   * 读状态文件；缺失视为空世界，坏文件直接失败。
   */
  private async load(): Promise<void> {
    await mkdir(this.directory, { recursive: true })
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
      throw new ReleaseError('store-corrupt', `state.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
    const record = objectAt(parsed, 'state.json')
    if (record.schemaVersion !== STATE_SCHEMA_VERSION) {
      throw new ReleaseError('store-corrupt', `state.json schemaVersion must be ${STATE_SCHEMA_VERSION}`)
    }
    if (!Array.isArray(record.releases) || !Array.isArray(record.stages) || !Array.isArray(record.entries)) {
      throw new ReleaseError('store-corrupt', 'state.json releases, stages and entries must be arrays')
    }
    let pointer: ReleasePointer | null = null
    if (record.pointer !== null && record.pointer !== undefined) {
      const raw = objectAt(record.pointer, 'state.json.pointer')
      pointer = Object.freeze({ releaseId: textAt(raw, 'releaseId', 'state.json.pointer'), since: numberAt(raw, 'since', 'state.json.pointer') })
    }
    const releases = record.releases.map((item, index) => parseRelease(item, `state.json.releases[${index}]`))
    if (pointer !== null && !releases.some((release) => release.releaseId === pointer.releaseId)) {
      throw new ReleaseError('store-corrupt', `state.json pointer names release ${pointer.releaseId} which is not in releases`)
    }
    this.state = {
      schemaVersion: STATE_SCHEMA_VERSION,
      pointer,
      releases,
      stages: record.stages.map((item, index) => parseCandidate(item, `state.json.stages[${index}]`)),
      entries: record.entries.map((item, index) => parseEntry(item, `state.json.entries[${index}]`)),
    }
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
   * 原子写下一份状态；成功后才换内存。
   * @param next - 下一份状态。
   */
  private async commit(next: StoreState): Promise<void> {
    await writeFileAtomic(this.file, `${JSON.stringify(next, null, 2)}\n`, { permissions: 0o600 })
    this.state = next
  }

  /**
   * 追加一条记录并写盘。
   * @param entry - 历史记录。
   * @param overrides - 同一次替换里要改的其它字段。
   */
  private async append(entry: HistoryEntry, overrides: Partial<Pick<StoreState, 'pointer' | 'releases' | 'stages'>> = {}): Promise<void> {
    await this.commit({
      schemaVersion: STATE_SCHEMA_VERSION,
      pointer: overrides.pointer === undefined ? this.state.pointer : overrides.pointer,
      releases: overrides.releases === undefined ? this.state.releases : overrides.releases,
      stages: overrides.stages === undefined ? this.state.stages : overrides.stages,
      entries: [...this.state.entries, entry],
    })
  }

  /**
   * 按 id 取已安装记录；状态文件里指针与记录一致由加载校验保证。
   * @param releaseId - 内容 id。
   * @returns 记录；没安装过时为 undefined。
   */
  private releaseOf(releaseId: string): ReleaseRecord | undefined {
    return this.state.releases.find((release) => release.releaseId === releaseId)
  }

  /**
   * 已安装 release 的内容目录。
   * @param releaseId - 内容 id。
   * @returns 目录绝对路径。
   */
  private releaseDirectory(releaseId: string): string {
    return join(this.directory, 'releases', releaseId)
  }

  /**
   * 候选副本目录。
   * @param stageId - 候选 id。
   * @returns 目录绝对路径。
   */
  private candidateDirectory(stageId: string): string {
    return join(this.directory, 'candidates', stageId)
  }

  /**
   * 把磁盘记录补上目录。
   * @param candidate - 磁盘记录。
   * @returns 带目录的候选。
   */
  private viewOf(candidate: StoredCandidate): StagedCandidate {
    return Object.freeze({ ...candidate, directory: this.candidateDirectory(candidate.stageId) })
  }

  /**
   * 等待状态加载完成；坏文件在这里明确失败。
   * @returns 加载完成。
   */
  async ready(): Promise<void> {
    await this.loading
  }

  /**
   * 当前世界；没 bootstrap 时为 undefined。
   * @returns 指针与它指向的记录。
   */
  async current(): Promise<ReleaseWorld | undefined> {
    await this.loading
    const pointer = this.state.pointer
    if (pointer === null) return undefined
    const release = this.releaseOf(pointer.releaseId)
    if (release === undefined) {
      throw new ReleaseError('store-corrupt', `current pointer names release ${pointer.releaseId} which is not installed`)
    }
    return { pointer, release }
  }

  /**
   * 已安装的全部 release，按安装顺序。
   * @returns 记录。
   */
  async releases(): Promise<readonly ReleaseRecord[]> {
    await this.loading
    return this.state.releases
  }

  /**
   * 全部候选副本，按提交顺序。
   * @returns 候选。
   */
  async stages(): Promise<readonly StagedCandidate[]> {
    await this.loading
    return this.state.stages.map((candidate) => this.viewOf(candidate))
  }

  /**
   * 全部历史记录，按发生顺序。
   * @returns 记录。
   */
  async history(): Promise<readonly HistoryEntry[]> {
    await this.loading
    return this.state.entries
  }

  /**
   * 把一个候选目录复制进候选区。
   *
   * 复制前先算源目录身份，复制后再算一遍；两次不一致说明复制掉东西或被改过，
   * 候选区被删掉并报错，不留下半份内容。
   * @param request - 候选目录与提交者。
   * @returns 候选。
   */
  async stage(request: StageRequest): Promise<StagedCandidate> {
    if (typeof request.from !== 'string' || request.from === '') {
      throw new ReleaseError('invalid-request', 'candidate source directory must be a non-empty path')
    }
    return await this.serialize(async () => {
      let identity: ReleaseIdentity
      try {
        identity = await readReleaseIdentity(request.from)
      } catch (error) {
        throw new ReleaseError('content-unhealthy', `candidate ${request.from} is not a release: ${error instanceof Error ? error.message : String(error)}`)
      }
      const stageId = randomUUID()
      const directory = this.candidateDirectory(stageId)
      await mkdir(join(this.directory, 'candidates'), { recursive: true })
      try {
        await cp(request.from, directory, { recursive: true })
      } catch (error) {
        throw new ReleaseError('install-failed', `cannot copy candidate ${request.from}: ${error instanceof Error ? error.message : String(error)}`)
      }
      const copied = await readReleaseIdentity(directory).catch((error: unknown) => {
        throw new ReleaseError('install-failed', `candidate copy ${directory} is not a release: ${error instanceof Error ? error.message : String(error)}`)
      })
      if (copied.releaseId !== identity.releaseId || copied.manifest.name !== identity.manifest.name) {
        await rm(directory, { recursive: true, force: true })
        throw new ReleaseError('stage-content-changed', `candidate copy did not reproduce the source content ${identity.releaseId}`)
      }
      const candidate: StagedCandidate = Object.freeze({
        stageId,
        releaseId: identity.releaseId,
        name: identity.manifest.name,
        content: identity.content,
        stagedAt: this.now(),
        actor: request.actor,
        directory,
      })
      await this.commit({
        schemaVersion: STATE_SCHEMA_VERSION,
        pointer: this.state.pointer,
        releases: this.state.releases,
        stages: [...this.state.stages, storedCandidate(candidate)],
        entries: this.state.entries,
      })
      return candidate
    })
  }

  /**
   * 对一个候选跑健康检查并记录报告。
   *
   * 报告钉在这个候选上；内容被改动过（身份对不上）时结构检查已经失败，切换不会
   * 通过。
   * @param stageId - 候选 id。
   * @param probe - 运行时探针；由介质所有者提供。
   * @returns 健康报告。
   */
  async health(stageId: string, probe: HealthProbe): Promise<HealthReport> {
    if (typeof stageId !== 'string' || stageId === '') {
      throw new ReleaseError('invalid-request', 'stageId must be a non-empty string')
    }
    return await this.serialize(async () => {
      const stored = this.state.stages.find((candidate) => candidate.stageId === stageId)
      if (stored === undefined) throw new ReleaseError('unknown-stage', `candidate ${stageId} is not staged`)
      const candidate = this.viewOf(stored)
      let manifest: ReleaseManifest
      try {
        manifest = await readReleaseManifest(candidate.directory)
      } catch (error) {
        throw new ReleaseError('stage-unhealthy', `candidate ${stageId} lost its manifest: ${error instanceof Error ? error.message : String(error)}`)
      }
      const report = await runHealth(
        {
          releaseId: candidate.releaseId,
          directory: candidate.directory,
          content: candidate.content,
          manifest,
        },
        probe,
        this.now,
      )
      await this.commit({
        schemaVersion: STATE_SCHEMA_VERSION,
        pointer: this.state.pointer,
        releases: this.state.releases,
        stages: this.state.stages.map((item) => (item.stageId === stageId ? { ...item, health: report } : item)),
        entries: this.state.entries,
      })
      return report
    })
  }

  /**
   * 安装第一个 release；世界此时还没有指针。
   *
   * 只能由人或离线 host 做，且只做结构检查：agent 还没起来，没有运行时探针可跑。
   * 报告如实写 `not-run`，切换（promote）要求的是 `passed`，两者不混。
   * @param request - 内容目录与 actor。
   * @returns 安装的记录。
   */
  async bootstrap(request: BootstrapRequest): Promise<ReleaseRecord> {
    if (typeof request.from !== 'string' || request.from === '') {
      throw new ReleaseError('invalid-request', 'bootstrap source directory must be a non-empty path')
    }
    return await this.serialize(async () => {
      if (request.actor === 'agent') {
        throw new ReleaseError('requires-user', 'the first release is installed by a person or the offline bootstrap, not by an agent')
      }
      if (this.state.pointer !== null) {
        throw new ReleaseError('world-already-bootstrapped', `the world already points at release ${this.state.pointer.releaseId}`)
      }
      const inspection = await inspect(request.from, undefined)
      if (!inspection.structural.ok || inspection.identity === undefined) {
        const failed = inspection.structural.checks.filter((check) => !check.ok).map((check) => `${check.name}: ${check.detail}`)
        throw new ReleaseError('content-unhealthy', `bootstrap content failed structural checks (${failed.join('; ')})`)
      }
      const identity = inspection.identity
      await this.install(request.from, identity.releaseId)
      const at = this.now()
      const record: ReleaseRecord = Object.freeze({
        releaseId: identity.releaseId,
        name: identity.manifest.name,
        content: identity.content,
        installedAt: at,
        actor: request.actor,
        health: Object.freeze({
          releaseId: identity.releaseId,
          at,
          structural: inspection.structural,
          runtime: Object.freeze({ status: 'not-run', checks: Object.freeze([]), reason: 'bootstrap' }),
        }),
      })
      await this.append(
        Object.freeze({ id: randomUUID(), kind: 'bootstrap', outcome: 'switched', at, actor: request.actor, from: null, to: identity.releaseId }),
        { pointer: Object.freeze({ releaseId: identity.releaseId, since: at }), releases: [...this.state.releases, record] },
      )
      return record
    })
  }

  /**
   * 把内容复制进内容区并复核。
   *
   * 已存在同 id 的目录时不再复制，但会重算身份：内容被改过的目录不能冒充这个
   * release。
   * @param source - 源目录。
   * @param releaseId - 期望的内容 id。
   */
  private async install(source: string, releaseId: string): Promise<void> {
    const target = this.releaseDirectory(releaseId)
    const existing = await stat(target).catch(() => undefined)
    if (existing === undefined) {
      await mkdir(join(this.directory, 'releases'), { recursive: true })
      try {
        await cp(source, target, { recursive: true })
      } catch (error) {
        throw new ReleaseError('install-failed', `cannot install release ${releaseId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const installed = await readReleaseIdentity(target).catch((error: unknown) => {
      throw new ReleaseError('release-content-corrupt', `installed release ${releaseId} is unreadable: ${error instanceof Error ? error.message : String(error)}`)
    })
    if (installed.releaseId !== releaseId) {
      // 装进去的内容不是它声称的那份：删掉这份坏内容（best-effort，失败也照常报错）。
      await rm(target, { recursive: true, force: true })
      throw new ReleaseError('install-failed', `installed content hashes to ${installed.releaseId}, not ${releaseId}`)
    }
  }

  /**
   * 切到一个候选：校验 → 装内容 → 需要时快照旧数据 → 一次原子改指针。
   *
   * 只有人或 host 能切；agent 可以提交候选，但不能让世界换掉。
   * @param request - 候选 id 与 actor。
   * @returns 新世界的记录。
   */
  async promote(request: PromoteRequest): Promise<ReleaseRecord> {
    if (typeof request.stageId !== 'string' || request.stageId === '') {
      throw new ReleaseError('invalid-request', 'stageId must be a non-empty string')
    }
    return await this.serialize(async () => {
      if (request.actor === 'agent') {
        throw new ReleaseError('requires-user', 'an agent can stage a candidate but cannot switch the world')
      }
      const pointer = this.state.pointer
      if (pointer === null) {
        throw new ReleaseError('world-not-bootstrapped', 'no release is current; the world must be bootstrapped before anything switches')
      }
      const current = this.releaseOf(pointer.releaseId)
      if (current === undefined) {
        throw new ReleaseError('store-corrupt', `current pointer names release ${pointer.releaseId} which is not installed`)
      }
      const stored = this.state.stages.find((candidate) => candidate.stageId === request.stageId)
      if (stored === undefined) throw new ReleaseError('unknown-stage', `candidate ${request.stageId} is not staged`)
      const health = stored.health
      if (health === undefined || !healthAllowsSwitch(health)) {
        throw new ReleaseError(
          'stage-unhealthy',
          `candidate ${request.stageId} cannot be promoted (${describeHealth(health)}); the current release stays ${current.releaseId}`,
        )
      }
      const candidate = this.viewOf(stored)
      if (candidate.releaseId === current.releaseId) {
        throw new ReleaseError('invalid-request', `candidate ${request.stageId} is the release the world already runs (${current.releaseId})`)
      }
      // 健康报告是给这份字节的：切换前再算一次身份，字节变了报告作废。
      const identity = await readReleaseIdentity(candidate.directory).catch((error: unknown) => {
        throw new ReleaseError('stage-content-changed', `candidate ${request.stageId} content is unreadable: ${error instanceof Error ? error.message : String(error)}`)
      })
      if (identity.releaseId !== candidate.releaseId) {
        throw new ReleaseError('stage-content-changed', `candidate ${request.stageId} content now hashes to ${identity.releaseId}, not ${candidate.releaseId}`)
      }
      try {
        await this.install(candidate.directory, candidate.releaseId)
      } catch (error) {
        const failure = error instanceof ReleaseError
          ? error
          : new ReleaseError('install-failed', `cannot install release ${candidate.releaseId}: ${error instanceof Error ? error.message : String(error)}`)
        await this.append(Object.freeze({
          id: randomUUID(),
          kind: 'promote',
          outcome: 'failed',
          at: this.now(),
          actor: request.actor,
          from: current.releaseId,
          to: candidate.releaseId,
          stageId: candidate.stageId,
          error: Object.freeze({ code: failure.code, message: failure.message }),
        }))
        throw failure
      }
      let outgoingSnapshotId: string | undefined
      if (candidate.content.schema !== current.content.schema) {
        outgoingSnapshotId = await this.snapshotOutgoing(current, candidate, request.actor, request.stageId)
      }
      const at = this.now()
      const installed = this.releaseOf(candidate.releaseId)
      const record: ReleaseRecord = installed ?? Object.freeze({
        releaseId: candidate.releaseId,
        name: candidate.name,
        content: candidate.content,
        installedAt: at,
        actor: request.actor,
        health,
      })
      await this.append(
        Object.freeze({
          id: randomUUID(),
          kind: 'promote',
          outcome: 'switched',
          at,
          actor: request.actor,
          from: current.releaseId,
          to: candidate.releaseId,
          stageId: candidate.stageId,
          ...(outgoingSnapshotId === undefined ? {} : { outgoingSnapshotId }),
        }),
        {
          pointer: Object.freeze({ releaseId: candidate.releaseId, since: at }),
          releases: installed === undefined ? [...this.state.releases, record] : this.state.releases,
        },
      )
      return record
    })
  }

  /**
   * schema 变更前给被换下的世界留一份数据快照。
   * @param current - 被换下的 world。
   * @param candidate - 要切过去的世界。
   * @param actor - 发起者。
   * @param stageId - 候选 id。
   * @returns 快照 id。
   */
  private async snapshotOutgoing(
    current: ReleaseRecord,
    candidate: StagedCandidate,
    actor: ReleaseActor,
    stageId: string,
  ): Promise<string> {
    if (this.data === undefined) {
      throw new ReleaseError(
        'schema-change-requires-data-plane',
        `release ${candidate.releaseId} changes the data schema (${current.content.schema} → ${candidate.content.schema}); switching an old schema out needs a data snapshot, and no data plane is configured`,
      )
    }
    let snapshot: DataSnapshot
    try {
      snapshot = await this.data.snapshot({ releaseId: current.releaseId, schemaHash: current.content.schema })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await this.append(Object.freeze({
        id: randomUUID(),
        kind: 'promote',
        outcome: 'failed',
        at: this.now(),
        actor,
        from: current.releaseId,
        to: candidate.releaseId,
        stageId,
        error: Object.freeze({ code: 'snapshot-failed' as ReleaseErrorCode, message }),
      }))
      throw new ReleaseError('snapshot-failed', `cannot snapshot the current data before the schema changes: ${message}`)
    }
    if (snapshot.schemaHash !== current.content.schema) {
      await this.append(Object.freeze({
        id: randomUUID(),
        kind: 'promote',
        outcome: 'failed',
        at: this.now(),
        actor,
        from: current.releaseId,
        to: candidate.releaseId,
        stageId,
        error: Object.freeze({
          code: 'snapshot-schema-mismatch' as ReleaseErrorCode,
          message: `snapshot ${snapshot.id} says schema ${snapshot.schemaHash}, the current data is ${current.content.schema}`,
        }),
      }))
      throw new ReleaseError(
        'snapshot-schema-mismatch',
        `snapshot ${snapshot.id} records schema ${snapshot.schemaHash}, but the current data schema is ${current.content.schema}`,
      )
    }
    return snapshot.id
  }

  /**
   * 指针切回另一个 release；schema 变了必须先恢复数据。
   *
   * 恢复顺序：找到切换前留下的旧数据快照 → 校验目标内容仍在 → 先给被丢弃的世界
   * 留一份快照 → 恢复 → 原子改指针。恢复失败时指针不动，历史记下被丢弃世界的
   * 快照 id，恢复态是明确的。
   * @param request - 目标、actor 与原因。
   * @returns 回滚结果。
   */
  async rollback(request: RollbackRequest): Promise<RollbackResult> {
    return await this.serialize(async () => {
      if (request.actor === 'agent') {
        throw new ReleaseError('requires-user', 'an agent cannot roll the world back; that decision is the user\'s')
      }
      const pointer = this.state.pointer
      if (pointer === null) {
        throw new ReleaseError('world-not-bootstrapped', 'no release is current; there is nothing to roll back from')
      }
      const current = this.releaseOf(pointer.releaseId)
      if (current === undefined) {
        throw new ReleaseError('store-corrupt', `current pointer names release ${pointer.releaseId} which is not installed`)
      }
      const targetId = request.to ?? this.previousReleaseId(current.releaseId)
      const target = this.releaseOf(targetId)
      if (target === undefined) {
        throw new ReleaseError('unknown-release', `release ${targetId} was never installed under this root`)
      }
      const targetDirectory = this.releaseDirectory(targetId)
      const installed = await readReleaseIdentity(targetDirectory).catch((error: unknown) => {
        throw new ReleaseError('release-content-corrupt', `release ${targetId} content is unreadable: ${error instanceof Error ? error.message : String(error)}`)
      })
      if (installed.releaseId !== target.releaseId) {
        throw new ReleaseError('release-content-corrupt', `release ${targetId} content now hashes to ${installed.releaseId}`)
      }
      const schemaChanged = target.content.schema !== current.content.schema
      let restoredSnapshotId: string | undefined
      let outgoingSnapshotId: string | undefined
      if (schemaChanged) {
        const data = this.data
        if (data === undefined) {
          throw new ReleaseError(
            'rollback-requires-data-plane',
            `release ${targetId} has data schema ${target.content.schema} but the current data is ${current.content.schema}; rolling back across a schema change needs a data plane to restore the snapshot`,
          )
        }
        const switchEntry = this.switchEntryOf(current.releaseId)
        const snapshotId = switchEntry?.outgoingSnapshotId
        if (snapshotId === undefined) {
          throw new ReleaseError(
            'rollback-snapshot-missing',
            `no data snapshot was recorded when release ${current.releaseId} was installed; the data cannot be brought back to schema ${target.content.schema}`,
          )
        }
        const snapshot = await data.read(snapshotId).catch((error: unknown) => {
          throw new ReleaseError('rollback-snapshot-missing', `snapshot ${snapshotId} cannot be read: ${error instanceof Error ? error.message : String(error)}`)
        })
        if (snapshot === undefined) {
          throw new ReleaseError('rollback-snapshot-missing', `snapshot ${snapshotId} does not exist on disk`)
        }
        if (snapshot.schemaHash !== target.content.schema) {
          throw new ReleaseError(
            'rollback-snapshot-schema-mismatch',
            `snapshot ${snapshotId} records schema ${snapshot.schemaHash}, but release ${targetId} expects ${target.content.schema}`,
          )
        }
        try {
          outgoingSnapshotId = (await data.snapshot({ releaseId: current.releaseId, schemaHash: current.content.schema })).id
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          await this.append(Object.freeze({
            id: randomUUID(),
            kind: 'rollback',
            outcome: 'failed',
            at: this.now(),
            actor: request.actor,
            from: current.releaseId,
            to: targetId,
            error: Object.freeze({ code: 'snapshot-failed' as ReleaseErrorCode, message }),
          }))
          throw new ReleaseError('snapshot-failed', `cannot snapshot the data being discarded before restoring: ${message}`)
        }
        try {
          await data.restore(snapshotId)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          await this.append(Object.freeze({
            id: randomUUID(),
            kind: 'rollback',
            outcome: 'failed',
            at: this.now(),
            actor: request.actor,
            from: current.releaseId,
            to: targetId,
            outgoingSnapshotId,
            error: Object.freeze({ code: 'rollback-restore-failed' as ReleaseErrorCode, message }),
          }))
          throw new ReleaseError(
            'rollback-restore-failed',
            `restoring snapshot ${snapshotId} failed: ${message}; the pointer still names ${current.releaseId} and the discarded data is kept in snapshot ${outgoingSnapshotId}`,
          )
        }
        restoredSnapshotId = snapshotId
      }
      const at = this.now()
      await this.append(
        Object.freeze({
          id: randomUUID(),
          kind: 'rollback',
          outcome: 'switched',
          at,
          actor: request.actor,
          from: current.releaseId,
          to: targetId,
          ...(restoredSnapshotId === undefined ? {} : { restoredSnapshotId }),
          ...(outgoingSnapshotId === undefined ? {} : { outgoingSnapshotId }),
          ...(request.reason === undefined ? {} : { reason: request.reason }),
        }),
        { pointer: Object.freeze({ releaseId: targetId, since: at }) },
      )
      return Object.freeze({
        release: target,
        previousReleaseId: current.releaseId,
        ...(restoredSnapshotId === undefined ? {} : { restoredSnapshotId }),
        ...(outgoingSnapshotId === undefined ? {} : { outgoingSnapshotId }),
      })
    })
  }

  /**
   * 最后一次把世界切成某个 release 的历史记录。
   * @param releaseId - 世界当前指向的 release。
   * @returns 记录；找不到时为 undefined。
   */
  private switchEntryOf(releaseId: string): HistoryEntry | undefined {
    for (let index = this.state.entries.length - 1; index >= 0; index -= 1) {
      const entry = this.state.entries[index]
      if (entry !== undefined && entry.outcome === 'switched' && entry.to === releaseId) return entry
    }
    return undefined
  }

  /**
   * 当前世界之前的那一个 release。
   * @param releaseId - 世界当前指向的 release。
   * @returns 上一 release id。
   */
  private previousReleaseId(releaseId: string): string {
    const entry = this.switchEntryOf(releaseId)
    if (entry === undefined || entry.from === null) {
      throw new ReleaseError('rollback-target-missing', `release ${releaseId} has no previous world to roll back to`)
    }
    return entry.from
  }
}

/**
 * 打开一个 release 存储并等待状态加载完成。
 * @param options - 数据根、可选数据面与时钟。
 * @returns 已就绪的存储。
 */
export async function openReleaseStore(options: ReleaseStoreOptions): Promise<ReleaseStore> {
  const store = new ReleaseStore(options)
  await store.ready()
  return store
}
