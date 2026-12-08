/**
 * CLI 的 home 写租约：写 session/record 前在 hostd 登记 `writers/<id>`，写完释放。
 *
 * 与 TUI 的差异只有一处：CLI 在没有 hostd 的 home 上仍然要能聊天/跑脚本
 * （`new-harness --home <空目录>` 是现有用法）。没有 `records/daemon.json` 时
 * 租约登记不了，CLI 选择把“未登记”作为显式状态返回给调用方，由它向 stderr 打
 * 一行警告：这时没有 hostd，也就没有 A 升级可以保护；一旦 hostd 出现，下一次
 * 写前会重新发现并登记。
 *
 * 有 hostd 时：CLI 每次写 home（建 harness、每一轮、reload/dispose）前
 * `POST /api/home/writers/register`，写完 `POST /api/home/writers/release`；
 * turn 中持有，空闲/退出释放；持有时按 TTL/3 续心跳。freezing/frozen 时只读
 * 状态、等解冻后重新登记（不把自己变成 freeze 等待的写者）；hostd 换地址时
 * 重读发现文件；请求遇到 `409 home-freezing/home-frozen` 时暂停、等解冻后重试一次。
 *
 * @module @new-harness/cli/lease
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
export type CliLeaseErrorCode =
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
export class CliLeaseError extends Error {
  /** 错误分类。 */
  readonly code: CliLeaseErrorCode

  /**
   * @param code - 错误分类。
   * @param message - 给人读的说明。
   */
  constructor(code: CliLeaseErrorCode, message: string) {
    super(message)
    this.name = 'CliLeaseError'
    this.code = code
  }
}

/** 打开写租约的选项。 */
export interface CliWriterLeaseOptions {
  /** harness home；租约登记在同一 home 的 hostd 上。 */
  readonly home: string
  /** 写者 id；缺省 `cli-<pid>`，同一 home 内唯一。 */
  readonly id?: string
  /** 写者类型；缺省 `cli`。 */
  readonly holder?: string
  /** 租约 TTL（毫秒）；缺省 {@link DEFAULT_WRITER_TTL_MS}。 */
  readonly ttlMs?: number
}

/** 一次 acquire 的结果：正常登记，或没有 hostd 可登记。 */
export type CliLeaseAcquisition = 'registered' | 'unregistered'

/** 写租约的当前状态；给诊断与证据读。 */
export interface CliLeaseState {
  /** 写者 id。 */
  readonly id: string
  /** 当前是否持有租约。 */
  readonly held: boolean
  /** 最近一次 acquire 是否登记成功；还没 acquire 过时省略。 */
  readonly registered?: boolean
  /** 最近连接的 hostd 地址；还没连过时省略。 */
  readonly baseUrl?: string
  /** 最近一次失败的原文；成功后清掉。 */
  readonly lastError?: string
}

/** CLI 面前的一份 home 写租约。 */
export interface CliWriterLease {
  /** 写者 id；release 用它找到租约。 */
  readonly id: string
  /**
   * 登记租约；冻结/等待解冻时先等，解冻后重新登记。
   * @param recordId - 正在写的 record；登记时带上，便于宿主显示谁在写什么。
   * @returns 登记成功，或没有 hostd 可登记。
   */
  acquire(recordId?: string): Promise<CliLeaseAcquisition>
  /**
   * 释放租约；没持有时是空操作。
   * @returns 释放完成。
   */
  release(): Promise<void>
  /**
   * 退出：停止心跳并释放；没有 hostd 时把失败记进状态。
   * @returns 关闭完成。
   */
  close(): Promise<void>
  /**
   * 当前租约状态。
   * @returns 写者 id、是否持有、地址与最近失败。
   */
  state(): CliLeaseState
  /** 暂停写的提示通道；CLI 把它写到 stderr。 */
  onPause?: (text: string) => void
}

/** 暂停写的提示正文；与 TUI 同一句。 */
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
 * 读 daemon 地址；没有 daemon.json 时返回 undefined。
 * @param home - harness home。
 * @returns API 根地址或 undefined。
 */
async function discoverBase(home: string): Promise<string | undefined> {
  const found = await discoverCapabilityDaemon(home)
  return found?.url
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
    throw new CliLeaseError(
      'daemon-unavailable',
      `home lease daemon at ${base} is unreachable: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const text = await response.text()
  let body: unknown
  try {
    body = text === '' ? undefined : JSON.parse(text)
  } catch {
    throw new CliLeaseError('daemon-unavailable', `home lease daemon at ${base} returned non-JSON (HTTP ${response.status})`)
  }
  if (!response.ok) {
    const error = typeof body === 'object' && body !== null
      ? (body as { error?: { code?: unknown; message?: unknown } }).error
      : undefined
    const code = typeof error?.code === 'string' ? error.code as CliLeaseErrorCode : 'http-error'
    const message = typeof error?.message === 'string' ? error.message : `home lease daemon responded with HTTP ${response.status}`
    throw new CliLeaseError(code, message)
  }
  return (body ?? {}) as Record<string, unknown>
}

/**
 * 等 home 解冻（frozen/freezing 都为 false）。
 *
 * 冻结期间只读状态、不登记租约：先登记会把自己变成 freeze 等待的写者。
 * hostd 不在时明确失败。
 * @param home - harness home。
 * @param onPause - 第一次暂停时的提示通道。
 * @returns 可写后 resolve。
 */
export async function waitForWritable(home: string, onPause?: (text: string) => void): Promise<void> {
  const resolved = resolve(home)
  let announced = false
  for (;;) {
    const base = await discoverBase(resolved)
    if (base === undefined) {
      throw new CliLeaseError('daemon-unavailable', `no capability record daemon is running for ${resolved}`)
    }
    const status = await request(base, 'status')
    if (status.frozen !== true && status.freezing !== true) return
    if (!announced) {
      announced = true
      onPause?.(PAUSED_NOTICE)
    }
    await delay(UNFREEZE_POLL_MS)
  }
}

/**
 * 打开一份 CLI 写租约；这时不连 hostd，第一次 acquire 才登记。
 * @param options - home、写者 id/holder 与 TTL。
 * @returns 写租约。
 */
export async function openCliWriterLease(options: CliWriterLeaseOptions): Promise<CliWriterLease> {
  const home = resolve(options.home)
  const id = options.id ?? `cli-${process.pid}`
  const holder = options.holder ?? 'cli'
  const ttlMs = options.ttlMs ?? DEFAULT_WRITER_TTL_MS
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error('lease ttlMs must be a positive number')

  let base: string | undefined
  let held = false
  let registered: boolean | undefined
  let recordId: string | undefined
  let lastError: string | undefined
  let heartbeatTimer: NodeJS.Timeout | undefined
  const lease: CliWriterLease = {
    id,
    acquire: async () => 'unregistered',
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
   * 确保拿到一个 daemon 地址；没有 daemon.json 时返回 undefined。
   * @returns API 根地址或 undefined。
   */
  const ensureBase = async (): Promise<string | undefined> => {
    if (base !== undefined) return base
    const found = await discoverBase(home)
    if (found !== undefined) base = found
    return base
  }

  /**
   * 发一次请求；地址不可达时重读发现文件、换地址后重试一次。
   * @param path - 相对 `/api/home` 的路径。
   * @param init - 方法/请求体。
   * @returns JSON 体；没有 daemon 时返回 undefined。
   */
  const call = async (path: string, init: { readonly method?: string; readonly body?: unknown } = {}): Promise<Record<string, unknown> | undefined> => {
    const current = await ensureBase()
    if (current === undefined) return undefined
    try {
      return await request(current, path, init)
    } catch (error) {
      if (!(error instanceof CliLeaseError) || error.code !== 'daemon-unavailable') throw error
      base = undefined
      const next = await discoverBase(home)
      if (next === undefined) return undefined
      base = next
      return await request(next, path, init)
    }
  }

  /**
   * 登记或续租。
   * @param target - 正在写的 record。
   * @returns 宿主返回的 frozen/freezing；没有 daemon 时 undefined。
   */
  const register = async (target: string | undefined): Promise<{ readonly frozen: boolean; readonly freezing: boolean } | undefined> => {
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
    if (body === undefined) return undefined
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
      if (error instanceof CliLeaseError && error.code === 'writer-unknown') return
      if (error instanceof CliLeaseError && error.code === 'daemon-unavailable') {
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
      if (status === undefined) lastError = `no record daemon for ${home}`
      else if (status.frozen || status.freezing) lastError = 'home is frozen while a write is in progress'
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

  lease.acquire = async (target?: string): Promise<CliLeaseAcquisition> => {
    if (held) return registered === true ? 'registered' : 'unregistered'
    // 没有 hostd 的 home 仍要能写：没有 daemon 就没有 A 升级可保护；调用方把
    // “unregistered” 报给用户，hostd 出现后的下一次写会重新发现并登记。
    if (await ensureBase() === undefined) {
      registered = false
      lastError = `no record daemon is running for ${home}; write is not registered`
      return 'unregistered'
    }
    await waitForWritable(home, (text) => lease.onPause?.(text))
    let status = await register(target)
    if (status !== undefined && (status.frozen || status.freezing)) {
      // status 与 register 之间刚好开始 freeze：把刚登记的租约还掉，别挡住它；解冻后重试一次。
      await release()
      await waitForWritable(home, (text) => lease.onPause?.(text))
      status = await register(target)
      if (status !== undefined && (status.frozen || status.freezing)) {
        await release()
        throw new CliLeaseError('home-frozen', 'home is still frozen after waiting; write was not started')
      }
    }
    if (status === undefined) {
      // hostd 在这两次请求之间消失：回到未登记写入，下一次写会重新发现。
      registered = false
      lastError = `no record daemon is running for ${home}; write is not registered`
      return 'unregistered'
    }
    recordId = target
    held = true
    registered = true
    lastError = undefined
    startHeartbeat()
    return 'registered'
  }

  lease.release = release
  lease.close = async (): Promise<void> => {
    stopHeartbeat()
    await release()
  }
  lease.state = () => ({
    id,
    held,
    ...(registered === undefined ? {} : { registered }),
    ...(base === undefined ? {} : { baseUrl: base }),
    ...(lastError === undefined ? {} : { lastError }),
  })
  return lease
}
