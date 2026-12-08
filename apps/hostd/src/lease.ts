/**
 * home 写租约：`<home>/home.lock` 由 hostd 独占持有，`<home>/writers/<id>.json`
 * 是其他写者（TUI/CLI）写 home 前登记的租约。
 *
 * 三条事实：
 *
 * - **一个 home 一个 hostd 写者**：home.lock 里是持有进程 pid；活着就拒绝第二个
 *   hostd，进程已经退出才接管。
 * - **写者租约是合作契约**：租约文件写 id/pid/holder/startedAt/heartbeatAt/ttl；
 *   写者崩溃或停止心跳后按 TTL 回收，回收发生在状态查询与升级冻结时点。
 * - **升级冻结是真的门**：freeze 先等现有租约全部释放（或按 TTL 回收），成功才
 *   进入 frozen；等待期间 freezing、冻结期间新写一律拒绝。超时是失败，不是静默
 *   成功。
 *
 * 本模块只动 `<home>` 下的锁与租约文件；坏文件直接报错，不跳过、不猜。
 *
 * @module @new-harness/hostd/lease
 */

import { mkdir, readdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '@new-harness/atomic-write'

/** home 锁冲突等 home 写租约相关的错误分类。 */
export type LeaseErrorCode =
  | 'home-locked'
  | 'invalid-lease'
  | 'writer-conflict'
  | 'writer-unknown'
  | 'freeze-timeout'
  | 'freeze-in-progress'
  | 'already-frozen'
  | 'not-frozen'
  | 'home-frozen'
  | 'home-freezing'

/** home 写租约的明确拒绝；调用方只看 code 决定显示与重试。 */
export class LeaseError extends Error {
  /** 错误分类。 */
  readonly code: LeaseErrorCode

  /**
   * @param code - 错误分类。
   * @param message - 给人读的说明。
   */
  constructor(code: LeaseErrorCode, message: string) {
    super(message)
    this.name = 'LeaseError'
    this.code = code
  }
}

/** home.lock 的内容：谁独占这个 home。 */
export interface HomeLockInfo {
  /** 持有 home 的进程 id。 */
  readonly pid: number
  /** 持有者标识，固定是 hostd。 */
  readonly holder: 'hostd'
  /** 拿锁时间（毫秒）。 */
  readonly startedAt: number
}

/** 一个写者租约。 */
export interface WriterLease {
  /** 写者 id；同一 home 内唯一，也是文件名。 */
  readonly id: string
  /** 写者进程 id。 */
  readonly pid: number
  /** 写者类型，例如 `tui` / `cli`。 */
  readonly holder: string
  /** 第一次登记时间（毫秒）。 */
  readonly startedAt: number
  /** 最近一次心跳（登记/续租）时间（毫秒）。 */
  readonly heartbeatAt: number
  /** 租约有效期（毫秒）；心跳超过它就算过期。 */
  readonly ttlMs: number
  /** 这个写者正在写的 record id；没有绑定时省略。 */
  readonly recordId?: string
}

/** 一条被回收的租约。 */
export interface ReclaimedLease {
  /** 写者 id。 */
  readonly id: string
  /** 写者进程 id。 */
  readonly pid: number
  /** 回收原因：进程已退出，或超过 TTL 没有心跳。 */
  readonly reason: 'process-gone' | 'ttl-expired'
}

/** 登记请求。 */
export interface RegisterWriterRequest {
  /** 写者 id；`[A-Za-z0-9._-]{1,64}`。 */
  readonly id: string
  /** 写者进程 id。 */
  readonly pid: number
  /** 写者类型。 */
  readonly holder: string
  /** 租约有效期；缺省用 hostd 的默认值。 */
  readonly ttlMs?: number
  /** 正在写的 record id。 */
  readonly recordId?: string
}

/** home 状态快照。 */
export interface HomeLeaseStatus {
  /** home.lock 的持有者。 */
  readonly lock: HomeLockInfo
  /** 是否已经冻结：新写全部拒绝。 */
  readonly frozen: boolean
  /** 是否正在等待现有租约释放。 */
  readonly freezing: boolean
  /** 冻结次数；升级切换后壳按它判断 world 变过。 */
  readonly freezeEpoch: number
  /** 当前仍有效的写者租约。 */
  readonly writers: readonly WriterLease[]
  /** 本次查询回收掉的过期租约。 */
  readonly reclaimed: readonly ReclaimedLease[]
}

/** 打开选项。 */
export interface HomeLeaseOptions {
  /** harness home。 */
  readonly home: string
  /** 时钟；缺省 Date.now。测试用它把 TTL 定死。 */
  readonly now?: () => number
  /** 默认写者租约 TTL（毫秒）；缺省 30 秒。 */
  readonly ttlMs?: number
  /** freeze 等待的默认超时（毫秒）；缺省 5 秒。 */
  readonly freezeTimeoutMs?: number
}

/** home 写租约管理器。 */
export interface HomeLease {
  /** home.lock 的持有信息。 */
  readonly lock: HomeLockInfo
  /** 登记或续租一个写者。 */
  register(request: RegisterWriterRequest): Promise<WriterLease>
  /** 释放一个写者租约。 */
  release(id: string): Promise<{ readonly released: boolean; readonly reclaimed?: ReclaimedLease }>
  /** 等现有租约释放后冻结；超时失败。 */
  freeze(options?: { readonly timeoutMs?: number }): Promise<{ readonly frozen: true; readonly waitedMs: number }>
  /** 解冻。 */
  unfreeze(): Promise<void>
  /** 查询当前状态；顺手回收过期租约。 */
  status(): Promise<HomeLeaseStatus>
  /** 内存里的冻结状态；写请求门闸用它，不读盘。 */
  state(): { readonly frozen: boolean; readonly freezing: boolean; readonly freezeEpoch: number }
  /** 释放 home.lock（宿主关闭）。 */
  close(): Promise<void>
}

/** 写者 id 允许的形状：直接当文件名，不允许路径分隔符。 */
const WRITER_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/

/** 默认写者 TTL：30 秒。 */
export const DEFAULT_WRITER_TTL_MS = 30_000

/** 默认 freeze 等待上限：5 秒。 */
export const DEFAULT_FREEZE_TIMEOUT_MS = 5_000

/** freeze 等待时的轮询间隔。 */
const FREEZE_POLL_MS = 50

/**
 * 判断进程是否还活着。
 * @param pid - 进程 id。
 * @returns 存活时为 true。
 */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * 校验并读出 home.lock。
 * @param file - 锁文件。
 * @returns 锁信息；文件不存在时 undefined。
 */
async function readHomeLock(file: string): Promise<HomeLockInfo | undefined> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new LeaseError('invalid-lease', `home.lock is not valid JSON: ${String(error)}`)
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new LeaseError('invalid-lease', 'home.lock must contain an object')
  }
  const value = parsed as Record<string, unknown>
  if (typeof value.pid !== 'number' || !Number.isInteger(value.pid) || value.pid <= 0) {
    throw new LeaseError('invalid-lease', 'home.lock.pid must be a positive integer')
  }
  if (value.holder !== 'hostd') {
    throw new LeaseError('invalid-lease', 'home.lock.holder must be "hostd"')
  }
  if (typeof value.startedAt !== 'number' || !Number.isFinite(value.startedAt)) {
    throw new LeaseError('invalid-lease', 'home.lock.startedAt must be a finite number')
  }
  return { pid: value.pid, holder: 'hostd', startedAt: value.startedAt }
}

/**
 * 校验并读出一个写者租约文件。
 * @param file - 租约文件。
 * @param id - 文件名推出的写者 id。
 * @returns 租约；文件不存在时 undefined。
 */
async function readLease(file: string, id: string): Promise<WriterLease | undefined> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new LeaseError('invalid-lease', `cannot read writer lease ${file}: ${String(error)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new LeaseError('invalid-lease', `writer lease ${file} is not valid JSON: ${String(error)}`)
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new LeaseError('invalid-lease', `writer lease ${file} must contain an object`)
  }
  const value = parsed as Record<string, unknown>
  if (value.id !== id) {
    throw new LeaseError('invalid-lease', `writer lease ${file} declares id ${String(value.id)}, expected ${id}`)
  }
  if (typeof value.pid !== 'number' || !Number.isInteger(value.pid) || value.pid <= 0) {
    throw new LeaseError('invalid-lease', `writer lease ${file}.pid must be a positive integer`)
  }
  if (typeof value.holder !== 'string' || value.holder.trim() === '') {
    throw new LeaseError('invalid-lease', `writer lease ${file}.holder must be a non-empty string`)
  }
  if (typeof value.startedAt !== 'number' || !Number.isFinite(value.startedAt)) {
    throw new LeaseError('invalid-lease', `writer lease ${file}.startedAt must be a finite number`)
  }
  if (typeof value.heartbeatAt !== 'number' || !Number.isFinite(value.heartbeatAt)) {
    throw new LeaseError('invalid-lease', `writer lease ${file}.heartbeatAt must be a finite number`)
  }
  if (typeof value.ttlMs !== 'number' || !Number.isFinite(value.ttlMs) || value.ttlMs <= 0) {
    throw new LeaseError('invalid-lease', `writer lease ${file}.ttlMs must be a positive number`)
  }
  if (value.recordId !== undefined && (typeof value.recordId !== 'string' || value.recordId === '')) {
    throw new LeaseError('invalid-lease', `writer lease ${file}.recordId must be a non-empty string when present`)
  }
  return {
    id,
    pid: value.pid,
    holder: value.holder,
    startedAt: value.startedAt,
    heartbeatAt: value.heartbeatAt,
    ttlMs: value.ttlMs,
    ...(value.recordId === undefined ? {} : { recordId: value.recordId }),
  }
}

/**
 * 打开一个 home 的写租约：取 home.lock，准备 writers 目录。
 *
 * home.lock 已经由活着的进程持有就直接失败（不带病共享一个 home）；持有者已经
 * 退出才接管。坏锁文件明确报错，不当成空。
 * @param options - home、时钟与默认值。
 * @returns 租约管理器。
 */
export async function openHomeLease(options: HomeLeaseOptions): Promise<HomeLease> {
  const now = options.now ?? Date.now
  const defaultTtlMs = options.ttlMs ?? DEFAULT_WRITER_TTL_MS
  const defaultFreezeTimeoutMs = options.freezeTimeoutMs ?? DEFAULT_FREEZE_TIMEOUT_MS
  if (!Number.isFinite(defaultTtlMs) || defaultTtlMs <= 0) throw new Error('ttlMs must be a positive number')
  if (!Number.isFinite(defaultFreezeTimeoutMs) || defaultFreezeTimeoutMs < 0) {
    throw new Error('freezeTimeoutMs must be a non-negative number')
  }
  const lockFile = join(options.home, 'home.lock')
  const writersDir = join(options.home, 'writers')
  await mkdir(options.home, { recursive: true })

  const existing = await readHomeLock(lockFile)
  // 同一进程里再开第二个 hostd 也不行：锁文件里有活着的 pid 就是已被占用。
  if (existing !== undefined && processAlive(existing.pid)) {
    throw new LeaseError(
      'home-locked',
      `home is already owned by hostd pid ${existing.pid} (${lockFile}); stop it before starting another hostd`,
    )
  }
  const lock: HomeLockInfo = { pid: process.pid, holder: 'hostd', startedAt: now() }
  await writeFileAtomic(lockFile, `${JSON.stringify(lock)}\n`, { permissions: 0o644 })
  await mkdir(writersDir, { recursive: true })

  let frozen = false
  let freezing = false
  let freezeEpoch = 0

  /**
   * 扫描 writers 目录，回收过期租约。
   * @returns 有效租约与被回收的租约。
   */
  const scan = async (): Promise<{ writers: WriterLease[]; reclaimed: ReclaimedLease[] }> => {
    const names = await readdir(writersDir).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[]
      throw error
    })
    const writers: WriterLease[] = []
    const reclaimed: ReclaimedLease[] = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -'.json'.length)
      if (!WRITER_ID_PATTERN.test(id)) {
        throw new LeaseError('invalid-lease', `writer lease file ${name} has an invalid id`)
      }
      const lease = await readLease(join(writersDir, name), id)
      // 读目录与读文件之间被删掉不算损坏，跳过即可。
      if (lease === undefined) continue
      const alive = processAlive(lease.pid)
      const expired = now() - lease.heartbeatAt > lease.ttlMs
      if (!alive || expired) {
        const reason = alive ? 'ttl-expired' : 'process-gone'
        await unlink(join(writersDir, name))
        reclaimed.push({ id, pid: lease.pid, reason })
        continue
      }
      writers.push(lease)
    }
    writers.sort((left, right) => left.startedAt - right.startedAt)
    return { writers, reclaimed }
  }

  /**
   * 写一份租约文件。
   * @param lease - 租约。
   */
  const writeLease = async (lease: WriterLease): Promise<void> => {
    await writeFileAtomic(join(writersDir, `${lease.id}.json`), `${JSON.stringify(lease)}\n`, { permissions: 0o644 })
  }

  return {
    lock,
    register: async (request) => {
      if (!WRITER_ID_PATTERN.test(request.id)) {
        throw new LeaseError('invalid-lease', `writer id "${request.id}" must match ${WRITER_ID_PATTERN}`)
      }
      if (!Number.isInteger(request.pid) || request.pid <= 0) {
        throw new LeaseError('invalid-lease', 'writer pid must be a positive integer')
      }
      if (request.holder.trim() === '') throw new LeaseError('invalid-lease', 'writer holder must be non-empty')
      if (request.ttlMs !== undefined && (!Number.isFinite(request.ttlMs) || request.ttlMs <= 0)) {
        throw new LeaseError('invalid-lease', 'writer ttlMs must be a positive number')
      }
      const existing = await readLease(join(writersDir, `${request.id}.json`), request.id)
      if (existing !== undefined && existing.pid !== request.pid && processAlive(existing.pid)) {
        throw new LeaseError(
          'writer-conflict',
          `writer ${request.id} is held by live pid ${existing.pid}; call the owner or wait for its lease to expire`,
        )
      }
      const at = now()
      const lease: WriterLease = {
        id: request.id,
        pid: request.pid,
        holder: request.holder,
        startedAt: existing?.pid === request.pid ? existing.startedAt : at,
        heartbeatAt: at,
        ttlMs: request.ttlMs ?? defaultTtlMs,
        ...(request.recordId === undefined ? {} : { recordId: request.recordId }),
      }
      await writeLease(lease)
      return lease
    },
    release: async (id) => {
      if (!WRITER_ID_PATTERN.test(id)) throw new LeaseError('invalid-lease', `writer id "${id}" is invalid`)
      const file = join(writersDir, `${id}.json`)
      const lease = await readLease(file, id)
      if (lease === undefined) throw new LeaseError('writer-unknown', `writer ${id} is not registered on this home`)
      await unlink(file)
      const reclaimed: ReclaimedLease | undefined = processAlive(lease.pid) && now() - lease.heartbeatAt <= lease.ttlMs
        ? undefined
        : { id, pid: lease.pid, reason: processAlive(lease.pid) ? 'ttl-expired' : 'process-gone' }
      return reclaimed === undefined ? { released: true } : { released: true, reclaimed }
    },
    freeze: async (freezeOptions) => {
      const timeoutMs = freezeOptions?.timeoutMs ?? defaultFreezeTimeoutMs
      if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('freeze timeoutMs must be a non-negative number')
      if (frozen) throw new LeaseError('already-frozen', 'home is already frozen')
      if (freezing) throw new LeaseError('freeze-in-progress', 'another freeze is already waiting for writers')
      freezing = true
      const startedAt = now()
      try {
        for (;;) {
          const { writers } = await scan()
          if (writers.length === 0) {
            frozen = true
            freezing = false
            freezeEpoch += 1
            return { frozen: true, waitedMs: now() - startedAt }
          }
          if (now() - startedAt >= timeoutMs) {
            freezing = false
            const pending = writers.map((writer) => `${writer.id}(${writer.holder},pid ${writer.pid})`).join(', ')
            throw new LeaseError(
              'freeze-timeout',
              `home still has writers after ${timeoutMs}ms: ${pending}; upgrade aborted, nothing was frozen`,
            )
          }
          await new Promise((resolve) => setTimeout(resolve, FREEZE_POLL_MS))
        }
      } catch (error) {
        freezing = false
        throw error
      }
    },
    unfreeze: async () => {
      if (!frozen) throw new LeaseError('not-frozen', 'home is not frozen')
      frozen = false
    },
    status: async () => {
      const { writers, reclaimed } = await scan()
      return { lock, frozen, freezing, freezeEpoch, writers, reclaimed }
    },
    state: () => ({ frozen, freezing, freezeEpoch }),
    close: async () => {
      await unlink(lockFile).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      })
    },
  }
}
