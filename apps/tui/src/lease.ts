/**
 * TUI 的 home 写租约：写 session/record 前在 hostd 登记 `writers/<id>`，写完释放。
 *
 * 三条事实：
 *
 * - **写者必须先登记**：hostd 在 A 升级时 freeze 这个 home，它等的是
 *   `writers/*` 里的租约；没有登记的写者无法被检测，所以 TUI 每次写 home 前
 *   都先 POST `/api/home/writers/register`，写完 POST `.../release`。
 * - **租约只覆盖一次写**：turn 进行中持有，turn 结束/空闲就释放；持有时按 TTL/3
 *   续心跳，进程崩溃或不再续时由 hostd 按 TTL 回收。
 * - **冻结期间不写**：freezing/frozen 时登记会被拒绝或返回暂停状态；TUI 不把
 *   冻结当成失败，而是显示“暂停写”，等解冻后重新登记继续，输入不丢。
 *
 * daemon 从 `<home>/records/daemon.json` 发现；请求失败时重读发现文件并在新
 * 地址上重新登记一次。hostd 不在时明确失败，不偷偷在没有租约的情况下写 home。
 *
 * @module @new-harness/tui/lease
 */

import { resolve } from 'node:path'
import { discoverCapabilityDaemon } from '@new-harness/capability-runtime'

/** hostd 的 home 写租约 API 前缀。 */
const HOME_API = '/api/home'

/** 默认写者 TTL：30 秒；心跳按三分之一续。 */
export const DEFAULT_WRITER_TTL_MS = 30_000

/** 等解冻时的轮询间隔（毫秒）。 */
const UNFREEZE_POLL_MS = 250

/** home 写租约的错误分类；与 hostd `LeaseErrorCode` 对同一批字符串。 */
export type TuiLeaseErrorCode =
  | 'daemon-unavailable'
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
  | 'http-error'

/** 写租约的明确拒绝；调用方只看 code 决定显示与重试。 */
export class TuiLeaseError extends Error {
  /** 错误分类。 */
  readonly code: TuiLeaseErrorCode

  /**
   * @param code - 错误分类。
   * @param message - 给人读的说明。
   */
  constructor(code: TuiLeaseErrorCode, message: string) {
    super(message)
    this.name = 'TuiLeaseError'
    this.code = code
  }
}

/** 打开写租约的选项。 */
export interface TuiWriterLeaseOptions {
  /** harness home；租约登记在同一 home 的 hostd 上。 */
  readonly home: string
  /** 写者 id；缺省 `tui-<pid>`，同一 home 内唯一。 */
  readonly id?: string
  /** 写者类型；缺省 `tui`。 */
  readonly holder?: string
  /** 租约 TTL（毫秒）；缺省 {@link DEFAULT_WRITER_TTL_MS}。 */
  readonly ttlMs?: number
}

/** 写租约的当前状态；给诊断与证据读，不参与文本 UI。 */
export interface TuiLeaseState {
  /** 写者 id。 */
  readonly id: string
  /** 当前是否持有租约。 */
  readonly held: boolean
  /** 最近连接的 hostd 地址；还没连过时省略。 */
  readonly baseUrl?: string
  /** 最近一次失败的原文；成功后清掉。 */
  readonly lastError?: string
}

/** TUI 面前的一份 home 写租约。 */
export interface TuiWriterLease {
  /** 写者 id；release 用它找到租约。 */
  readonly id: string
  /**
   * 登记租约；冻结/等待解冻时先等，解冻后重新登记。
   * @param recordId - 正在写的 record；登记时带上，便于宿主显示谁在写什么。
   * @returns 持有租约后 resolve。
   */
  acquire(recordId?: string): Promise<void>
  /**
   * 释放租约；没持有时是空操作。
   * @returns 释放完成。
   */
  release(): Promise<void>
  /**
   * 进程退出：停止心跳并释放；没有 hostd 时把失败记进状态。
   * @returns 关闭完成。
   */
  close(): Promise<void>
  /**
   * 当前租约状态。
   * @returns 写者 id、是否持有、地址与最近失败。
   */
  state(): TuiLeaseState
  /** 暂停写的提示通道；`runTui()` 用它把“升级中，暂停写”写进界面。 */
  onPause?: (text: string) => void
}

/** 等解冻的选项。 */
export interface WaitForWritableOptions {
  /** 第一次发现 frozen/freezing 时调用一次。 */
  readonly onPause?: (text: string) => void
}

/** 暂停写的提示正文；壳与能力命令共用同一句。 */
export const PAUSED_NOTICE = 'upgrade in progress: writes paused; waiting for unfreeze'

/**
 * 等一会儿。
 * @param ms - 毫秒。
 * @returns 到点后 resolve。
 */
async function delay(ms: number): Promise<void> {
  await new Promise<void>((done) => {
    setTimeout(done, ms)
  })
}

/**
 * 读 daemon 地址；hostd 不在时明确失败。
 * @param home - harness home。
 * @returns API 根地址。
 */
async function discoverBase(home: string): Promise<string> {
  const found = await discoverCapabilityDaemon(home)
  if (found === undefined) {
    throw new TuiLeaseError(
      'daemon-unavailable',
      `no capability record daemon is running for ${home}; start the host and retry`,
    )
  }
  return found.url
}

/**
 * 发一次 home API 请求；非 2xx 时按宿主错误码抛错。
 * @param base - API 根地址。
 * @param path - 相对 `/api/home` 的路径。
 * @param init - 方法/请求体。
 * @returns JSON 体；空体当空对象。
 */
async function request(base: string, path: string, init: { readonly method?: string; readonly body?: unknown } = {}): Promise<Record<string, unknown>> {
  let response: Response
  try {
    response = await fetch(`${base}${HOME_API}/${path}`, {
      method: init.method ?? 'GET',
      ...(init.body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.body) }),
    })
  } catch (error) {
    throw new TuiLeaseError(
      'daemon-unavailable',
      `home lease daemon at ${base} is unreachable: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const text = await response.text()
  let body: unknown
  try {
    body = text === '' ? undefined : JSON.parse(text)
  } catch {
    throw new TuiLeaseError('daemon-unavailable', `home lease daemon at ${base} returned non-JSON (HTTP ${response.status})`)
  }
  if (!response.ok) {
    const error = typeof body === 'object' && body !== null
      ? (body as { error?: { code?: unknown; message?: unknown } }).error
      : undefined
    const code = typeof error?.code === 'string' ? error.code as TuiLeaseErrorCode : 'http-error'
    const message = typeof error?.message === 'string' ? error.message : `home lease daemon responded with HTTP ${response.status}`
    throw new TuiLeaseError(code, message)
  }
  return (body ?? {}) as Record<string, unknown>
}

/** hostd 的 home 状态快照。 */
interface HomeLeaseStatus {
  /** 是否已经冻结。 */
  readonly frozen: boolean
  /** 是否正在等待写者释放。 */
  readonly freezing: boolean
}

/**
 * 读一次 home 状态。
 * @param home - harness home。
 * @returns frozen/freezing。
 */
async function readStatus(home: string): Promise<HomeLeaseStatus> {
  const body = await request(await discoverBase(home), 'status')
  return { frozen: body.frozen === true, freezing: body.freezing === true }
}

/**
 * 等 home 解冻（frozen/freezing 都为 false）。
 *
 * 冻结期间只读状态、不登记租约：先登记会把自己变成 freeze 等待的写者，把升级
 * 拖到超时。hostd 完全不在时明确失败（写没有开始），不在没有租约的情况下继续写。
 * @param home - harness home。
 * @param options - 第一次暂停时的提示通道。
 * @returns 可写后 resolve。
 */
export async function waitForWritable(home: string, options: WaitForWritableOptions = {}): Promise<void> {
  const resolved = resolve(home)
  let announced = false
  for (;;) {
    const status = await readStatus(resolved)
    if (!status.frozen && !status.freezing) return
    if (!announced) {
      announced = true
      options.onPause?.(PAUSED_NOTICE)
    }
    await delay(UNFREEZE_POLL_MS)
  }
}

/**
 * 打开一份 TUI 写租约；这时不连 hostd，第一次 acquire 才登记。
 * @param options - home、写者 id/holder 与 TTL。
 * @returns 写租约。
 */
export async function openTuiWriterLease(options: TuiWriterLeaseOptions): Promise<TuiWriterLease> {
  const home = resolve(options.home)
  const id = options.id ?? `tui-${process.pid}`
  const holder = options.holder ?? 'tui'
  const ttlMs = options.ttlMs ?? DEFAULT_WRITER_TTL_MS
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error('lease ttlMs must be a positive number')

  let base: string | undefined
  let held = false
  let recordId: string | undefined
  let lastError: string | undefined
  let heartbeatTimer: NodeJS.Timeout | undefined
  const lease: TuiWriterLease = {
    id,
    acquire: async () => undefined,
    release: async () => undefined,
    close: async () => undefined,
    state: () => ({ id, held: false }),
  }

  /**
   * 把错误压成一行文本。
   * @param error - 捕获到的值。
   * @returns 可读文本。
   */
  const describe = (error: unknown): string => error instanceof Error ? error.message : String(error)

  /**
   * 发一次请求；地址不可达时重读发现文件、换地址后重试一次。
   * @param path - 相对 `/api/home` 的路径。
   * @param init - 方法/请求体。
   * @returns JSON 体。
   */
  const call = async (path: string, init: { readonly method?: string; readonly body?: unknown } = {}): Promise<Record<string, unknown>> => {
    const current = base ?? await discoverBase(home)
    base = current
    try {
      return await request(current, path, init)
    } catch (error) {
      if (!(error instanceof TuiLeaseError) || error.code !== 'daemon-unavailable') throw error
      base = undefined
      const next = await discoverBase(home)
      base = next
      return await request(next, path, init)
    }
  }

  /**
   * 登记或续租；返回宿主当前的冻结状态。
   * @param target - 正在写的 record。
   * @returns 宿主返回的 frozen/freezing。
   */
  const register = async (target: string | undefined): Promise<HomeLeaseStatus> => {
    const body = await call('writers/register', {
      method: 'POST',
      body: {
        id,
        pid: process.pid,
        holder,
        ttlMs,
        ...(target === undefined ? {} : { recordId: target }),
      },
    })
    return { frozen: body.frozen === true, freezing: body.freezing === true }
  }

  /**
   * 释放租约；租约已经不在（TTL 回收/宿主重启）视为已释放。
   * @returns 释放完成。
   */
  const release = async (): Promise<void> => {
    stopHeartbeat()
    if (!held) return
    held = false
    try {
      await call('writers/release', { method: 'POST', body: { id } })
    } catch (error) {
      if (error instanceof TuiLeaseError && error.code === 'writer-unknown') return
      if (error instanceof TuiLeaseError && error.code === 'daemon-unavailable') {
        // hostd 不在时无法请求释放；租约文件会按 TTL 被下一个 hostd 回收，失败留在状态里。
        lastError = describe(error)
        return
      }
      throw error
    }
  }

  /** 停止心跳；重复调用是空操作。 */
  function stopHeartbeat(): void {
    if (heartbeatTimer === undefined) return
    clearInterval(heartbeatTimer)
    heartbeatTimer = undefined
  }

  /**
   * 持租约期间续心跳；失败记进状态，下一拍继续。
   * @returns 续租完成。
   */
  const beat = async (): Promise<void> => {
    if (!held) return
    try {
      const status = await register(recordId)
      if (status.frozen || status.freezing) lastError = 'home is frozen while a write is in progress'
      else lastError = undefined
    } catch (error) {
      lastError = describe(error)
    }
  }

  /** 开始按 TTL 三分之一续心跳。 */
  function startHeartbeat(): void {
    if (heartbeatTimer !== undefined) return
    heartbeatTimer = setInterval(() => {
      void beat()
    }, Math.max(1000, Math.floor(ttlMs / 3)))
    heartbeatTimer.unref()
  }

  /**
   * 冻结/等待冻结时先等解冻；第一次暂停时通知界面。
   * @returns 可写后 resolve。
   */
  const waitUntilWritable = async (): Promise<void> => {
    const status = await call('status')
    if (status.frozen !== true && status.freezing !== true) return
    await waitForWritable(home, {
      onPause: (text) => lease.onPause?.(text),
    })
  }

  lease.acquire = async (target?: string): Promise<void> => {
    if (held) return
    await waitUntilWritable()
    let status = await register(target)
    if (status.frozen || status.freezing) {
      // status 与 register 之间刚好开始 freeze：把刚登记的租约还掉，别挡住它；解冻后重试一次。
      await release()
      await waitForWritable(home, { onPause: (text) => lease.onPause?.(text) })
      status = await register(target)
      if (status.frozen || status.freezing) {
        await release()
        throw new TuiLeaseError('home-frozen', 'home is still frozen after waiting; write was not started')
      }
    }
    recordId = target
    held = true
    lastError = undefined
    startHeartbeat()
  }

  lease.release = release
  lease.close = async (): Promise<void> => {
    stopHeartbeat()
    await release()
  }
  lease.state = () => ({
    id,
    held,
    ...(base === undefined ? {} : { baseUrl: base }),
    ...(lastError === undefined ? {} : { lastError }),
  })
  return lease
}
