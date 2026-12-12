/**
 * record-first 的 capability daemon：一个 home 一个单写者，事实全部落在
 * `<home>/records/capabilities.jsonl`。
 *
 * 它不持有第二份激活状态：每次操作先按需 append 结算事件，再从 record 事件
 * fold 出激活/租约/结算；状态写入也是 record 事件。所有壳（TUI、studio、未来
 * app）通过同一个 daemon 的本地传输层共享同一条 record。
 *
 * @module @new-harness/capability-runtime/daemon
 */

import { mkdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '@new-harness/atomic-write'
import type { RecordEvent } from '@new-harness/record'
import { CapabilityHostError } from './errors.ts'
import type {
  ActivationActor,
  ActivationFilter,
  ActivationRecord,
  ActivationScope,
  CapabilityAction,
  SettlementFilter,
  SettlementRow,
} from './events.ts'
import { foldCapabilityEvents } from './fold.ts'
import type { CapabilityFold } from './fold.ts'
import { CapabilityRecordLog } from './log.ts'

/** 默认 preview 租期：10 分钟。 */
export const DEFAULT_LEASE_MS = 10 * 60_000

/** 创建 preview 租约的请求。 */
export interface PreviewRequest {
  /** 能力包 id；内容身份由 `identity` 解析。 */
  readonly capabilityId: string
  /** 持有这条租约的壳标识。 */
  readonly holderId: string
  /** 生效范围。 */
  readonly scope: ActivationScope
  /** 范围目标：conversation 是 record id。 */
  readonly target: string
  /** 发起者。 */
  readonly createdBy: ActivationActor
  /** 本次租期；缺省用 daemon 的租期。 */
  readonly leaseMs?: number
}

/** 保留请求的意图来源；审批自动放行不算用户保留。 */
export type KeepOrigin = 'explicit' | 'approval-flag'

/** 保留请求。 */
export interface KeepRequest {
  /** preview 激活 id。 */
  readonly id: string
  /** 保留者；只有 user 可以保留。 */
  readonly actor: ActivationActor
  /** 意图来源；只有 explicit 可以保留。 */
  readonly origin: KeepOrigin
}

/** 取消请求。 */
export interface CancelRequest {
  /** preview 激活 id。 */
  readonly id: string
  /** 取消者。 */
  readonly actor: ActivationActor
  /** 原因；缺省由 actor 生成。 */
  readonly reason?: string
}

/** 壳接入的请求。 */
export interface AttachRequest {
  /** 壳标识；同一壳实例存活期间保持不变。 */
  readonly holderId: string
}

/** 壳离开的请求。 */
export interface DetachRequest {
  /** 壳标识。 */
  readonly holderId: string
  /** 原因；缺省 holder-detached。 */
  readonly reason?: string
}

/** 一次 attach 的结果。 */
export interface AttachResult {
  /** 刚接入的壳。 */
  readonly holderId: string
  /** 当前所有接入的壳。 */
  readonly attached: readonly string[]
  /** 本次接入结算掉的租约。 */
  readonly settlements: readonly SettlementRow[]
}

/** 一次 detach 的结果。 */
export interface DetachResult {
  /** 离开的壳。 */
  readonly holderId: string
  /** 本次结算掉的租约。 */
  readonly settlements: readonly SettlementRow[]
}

/** 一次状态快照。 */
export interface CapabilityDaemonState {
  /** 宿主时间（毫秒）。 */
  readonly serverTime: number
  /** 默认租期（毫秒）。 */
  readonly leaseMs: number
  /** 当前接入的壳。 */
  readonly attached: readonly string[]
  /** 正在生效的激活。 */
  readonly active: readonly ActivationRecord[]
  /** 仍活着的 preview 租约。 */
  readonly previews: readonly ActivationRecord[]
  /** 全部结算结果。 */
  readonly settlements: readonly SettlementRow[]
  /** 到期结束的结算结果。 */
  readonly expired: readonly SettlementRow[]
}

/** 状态后端：capability runtime 读写的唯一状态通道。 */
export interface CapabilityStateBackend {
  /**
   * 读一个状态命名空间。
   * @param capabilityId - 能力 id。
   * @param scope - `global` 或 `session`。
   * @param sessionId - 会话 id（conversation 范围）。
   * @param namespace - preview 等隔离命名空间；省略表示 live。
   * @returns 当前版本与值；从未写过时版本为 0。
   */
  read(
    capabilityId: string,
    scope: 'global' | 'session',
    sessionId: string,
    namespace?: string,
  ): Promise<{ readonly version: number; readonly value: unknown }>
  /**
   * 写一个状态命名空间。
   * @param capabilityId - 能力 id。
   * @param scope - `global` 或 `session`。
   * @param sessionId - 会话 id（conversation 范围）。
   * @param value - 新状态。
   * @param expectedVersion - 调用方读到的版本；不符即冲突。
   * @param namespace - preview 等隔离命名空间；省略表示 live。
   * @returns 新版本。
   */
  write(
    capabilityId: string,
    scope: 'global' | 'session',
    sessionId: string,
    value: unknown,
    expectedVersion: number,
    namespace?: string,
  ): Promise<number>
}

/** daemon 选项。 */
export interface CapabilityDaemonOptions {
  /** harness home；日志写进 `<home>/records/capabilities.jsonl`。 */
  readonly home: string
  /** 能力内容身份：capabilityId → packageHash；未知能力返回 undefined。 */
  readonly identity: (capabilityId: string) => string | undefined
  /** preview 默认租期（毫秒）；缺省 {@link DEFAULT_LEASE_MS}。 */
  readonly leaseMs?: number
}

/** record-first 的 capability daemon。 */
export interface CapabilityDaemon {
  /** 该 daemon 的 harness home。 */
  readonly home: string
  /** daemon 拥有的 record 事件日志。 */
  readonly log: CapabilityRecordLog
  /** 壳接入；接入时点结算到期租约。 */
  attach(request: AttachRequest): Promise<AttachResult>
  /** 壳离开；它的 preview 租约按 detached 结算。 */
  detach(request: DetachRequest): Promise<DetachResult>
  /** 发起一次 preview 租约。 */
  preview(request: PreviewRequest): Promise<ActivationRecord>
  /** 保留一条 live preview；只有用户显式保留才行。 */
  keep(request: KeepRequest): Promise<ActivationRecord>
  /** 取消一条 live preview。 */
  cancel(request: CancelRequest): Promise<ActivationRecord>
  /** 结算到期租约并返回结算结果。 */
  sweep(): Promise<readonly SettlementRow[]>
  /** 取一条激活记录。 */
  get(id: string): Promise<ActivationRecord | undefined>
  /** 当前 active 激活。 */
  active(filter?: ActivationFilter): Promise<readonly ActivationRecord[]>
  /** 当前活着的 preview 租约。 */
  previews(filter?: ActivationFilter): Promise<readonly ActivationRecord[]>
  /** 全部激活历史。 */
  history(): Promise<readonly ActivationRecord[]>
  /** 到期结束的结算结果。 */
  expired(filter?: SettlementFilter): Promise<readonly SettlementRow[]>
  /** 全部结算结果。 */
  settlements(filter?: SettlementFilter): Promise<readonly SettlementRow[]>
  /** 一次取全部事实。 */
  state(): Promise<CapabilityDaemonState>
  /** 状态读写通道。 */
  readonly states: CapabilityStateBackend
  /**
   * 把来源 record 的 conversation 激活继承到新 record（fork）。
   * @param fromTarget - 来源 record id。
   * @param toTarget - 新 record id。
   * @returns 新 record 上继承出来的 active 激活。
   */
  inheritRecord(fromTarget: string, toTarget: string): Promise<readonly ActivationRecord[]>
  /**
   * 结束一个被删除 record 上的全部 live conversation 激活。
   * @param target - record id。
   * @param reason - 结束原因。
   * @returns 本次结束的结算结果。
   */
  retireRecord(target: string, reason: string): Promise<readonly SettlementRow[]>
  /** 记一条能力动作事实。 */
  recordAction(action: CapabilityAction): Promise<void>
  /** 订阅全部 record 事件；返回取消订阅函数。 */
  onEvent(listener: (event: RecordEvent) => void): () => void
  /** 宿主关闭：结算全部 preview，之后拒绝写请求。 */
  close(): Promise<readonly SettlementRow[]>
}

/**
 * 生成状态 key。
 * @param capabilityId - 能力 id。
 * @param scope - `global` 或 `session`。
 * @param sessionId - 会话 id。
 * @param namespace - 隔离命名空间。
 * @returns 状态 key。
 */
function stateKeyOf(
  capabilityId: string,
  scope: 'global' | 'session',
  sessionId: string,
  namespace?: string,
): string {
  if (namespace !== undefined) return `${capabilityId}@${namespace}`
  return scope === 'session' ? `${capabilityId}@session:${sessionId}` : `${capabilityId}@global`
}

/**
 * 按过滤条件筛激活记录。
 * @param records - 全部记录。
 * @param filter - 过滤条件。
 * @returns 命中的记录。
 */
function filterActivations(
  records: readonly ActivationRecord[],
  filter: ActivationFilter,
): readonly ActivationRecord[] {
  return records.filter((record) => (filter.scope === undefined || record.scope === filter.scope)
    && (filter.target === undefined || record.target === filter.target)
    && (filter.status === undefined || record.status === filter.status)
    && (filter.capabilityId === undefined || record.capabilityId === filter.capabilityId))
}

/**
 * 按过滤条件筛结算结果。
 * @param rows - 全部结算。
 * @param filter - 过滤条件。
 * @returns 命中的结算。
 */
function filterSettlements(
  rows: readonly SettlementRow[],
  filter: SettlementFilter,
): readonly SettlementRow[] {
  return rows.filter((row) => (filter.outcome === undefined || row.outcome === filter.outcome)
    && (filter.capabilityId === undefined || row.capabilityId === filter.capabilityId)
    && (filter.scope === undefined || row.scope === filter.scope)
    && (filter.target === undefined || row.target === filter.target)
    && (filter.since === undefined || row.at >= filter.since))
}

/**
 * 创建并恢复一个 home 的 capability daemon。
 *
 * 启动顺序：拿单写者锁 → 读/修复日志 → fold → 把上一个进程残留的 preview 用
 * `capability/detach`（原因 `host-restart`）结算掉。坏记录或锁被占都会让创建
 * 失败，不带着坏状态继续服务。
 * @param options - home、身份解析与租期。
 * @returns 已就绪的 daemon。
 */
export async function createCapabilityDaemon(options: CapabilityDaemonOptions): Promise<CapabilityDaemon> {
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) {
    throw new CapabilityHostError('invalid-request', 'leaseMs must be a positive number')
  }
  const log = await CapabilityRecordLog.open({ home: options.home })
  const holders = new Set<string>()
  const listeners = new Set<(event: RecordEvent) => void>()
  let closed = false
  let chain: Promise<unknown> = Promise.resolve()

  /**
   * 把操作排到链尾，保证同一 daemon 内的写与结算不交错。
   * @param task - 操作。
   * @returns 操作结果。
   */
  const run = async <T>(task: () => Promise<T>): Promise<T> => {
    const previous = chain
    const next = previous.then(task, task)
    chain = next.catch(() => undefined)
    return await next
  }

  /** 当前 fold 结果；每次操作现算，不缓存派生状态。 */
  const fold = (): CapabilityFold => foldCapabilityEvents(log.events())

  /** 写操作前的关闭检查。 */
  const assertOpen = (): void => {
    if (closed) throw new CapabilityHostError('host-closed', 'capability daemon is closed')
  }

  /**
   * 把从 fromSeq 起追加的事件投递给订阅者。
   * @param fromSeq - 追加前的日志长度。
   */
  const announce = (fromSeq: number): void => {
    const appended = log.events().slice(fromSeq)
    for (const event of appended) {
      for (const listener of listeners) listener(event)
    }
  }

  /**
   * 结算到期 preview 租约：append expire 事件并落盘。
   * @returns 本次结束的结算结果。
   */
  const settleExpired = async (): Promise<readonly SettlementRow[]> => {
    const before = log.events().length
    const now = Date.now()
    const due = fold().activations.filter((record) => record.status === 'preview'
      && record.expiresAt !== undefined && record.expiresAt <= now)
    if (due.length === 0) return Object.freeze([])
    for (const record of due) {
      await log.append('capability/expire', { activationId: record.id, reason: 'lease-expired' })
    }
    await log.flush()
    announce(before)
    const ids = new Set(due.map((record) => record.id))
    return Object.freeze(fold().settlements.filter((row) => ids.has(row.activationId) && row.outcome === 'expired'))
  }

  /**
   * 取一条仍活着的 preview；否则按分类拒绝。
   * @param id - 激活 id。
   * @param code - 不匹配时用的错误码。
   * @returns 记录。
   */
  const livePreviewOf = (id: string, code: 'keep-not-preview' | 'cancel-not-preview'): ActivationRecord => {
    if (id === '') throw new CapabilityHostError('invalid-request', 'id must be non-empty')
    const record = fold().activations.find((entry) => entry.id === id)
    if (record === undefined) throw new CapabilityHostError('unknown-activation', `activation ${id} not found`)
    if (record.status !== 'preview') {
      throw new CapabilityHostError(code, `activation ${id} is ${record.status}, not a live preview`)
    }
    return record
  }

  /**
   * 追加一个事件、落盘、投递。
   * @param before - 追加前的日志长度。
   */
  const commit = async (before: number): Promise<void> => {
    await log.flush()
    announce(before)
  }

  // 启动结算：上一个进程里的 preview 不可能还有持有者。
  const leftovers = fold().activations.filter((record) => record.status === 'preview')
  for (const record of leftovers) {
    await log.append('capability/detach', {
      activationId: record.id,
      holderId: record.holderId ?? 'unknown',
      reason: 'host-restart',
    })
  }
  if (leftovers.length > 0) await log.flush()

  return {
    home: options.home,
    log,
    attach: async (request) => await run(async () => {
      assertOpen()
      if (request.holderId === '') throw new CapabilityHostError('invalid-request', 'holderId must be non-empty')
      if (holders.has(request.holderId)) {
        throw new CapabilityHostError('holder-already-attached', `holder ${request.holderId} is already attached`)
      }
      // 接入时点只结算到期租约；别的壳的 live preview 不归这次接入处理。
      const settlements = await settleExpired()
      holders.add(request.holderId)
      return { holderId: request.holderId, attached: [...holders], settlements }
    }),
    detach: async (request) => await run(async () => {
      assertOpen()
      if (!holders.has(request.holderId)) {
        throw new CapabilityHostError('holder-not-attached', `holder ${request.holderId} is not attached`)
      }
      holders.delete(request.holderId)
      const before = log.events().length
      const held = fold().activations.filter((record) => record.status === 'preview' && record.holderId === request.holderId)
      for (const record of held) {
        await log.append('capability/detach', {
          activationId: record.id,
          holderId: request.holderId,
          reason: request.reason ?? 'holder-detached',
        })
      }
      if (held.length === 0) return { holderId: request.holderId, settlements: Object.freeze([]) }
      await commit(before)
      const ids = new Set(held.map((record) => record.id))
      return {
        holderId: request.holderId,
        settlements: Object.freeze(fold().settlements.filter((row) => ids.has(row.activationId))),
      }
    }),
    preview: async (request) => await run(async () => {
      assertOpen()
      if (request.scope !== 'conversation' && request.scope !== 'home' && request.scope !== 'application') {
        throw new CapabilityHostError('invalid-request', 'scope must be conversation, home or application')
      }
      if (request.capabilityId === '' || request.target === '' || request.holderId === '') {
        throw new CapabilityHostError('invalid-request', 'capabilityId, target and holderId must be non-empty')
      }
      if (request.createdBy !== 'user' && request.createdBy !== 'agent') {
        throw new CapabilityHostError('invalid-request', 'createdBy must be user or agent')
      }
      if (!holders.has(request.holderId)) {
        throw new CapabilityHostError('holder-not-attached', `holder ${request.holderId} is not attached`)
      }
      const packageHash = options.identity(request.capabilityId)
      if (packageHash === undefined) {
        throw new CapabilityHostError('unknown-capability', `capability ${request.capabilityId} is not in the catalog`)
      }
      await settleExpired()
      const duplicate = fold().activations.find((record) => record.status === 'preview'
        && record.scope === request.scope
        && record.target === request.target
        && record.capabilityId === request.capabilityId)
      if (duplicate !== undefined) {
        throw new CapabilityHostError(
          'preview-exists',
          `a live preview for ${request.capabilityId} already exists on ${request.scope}:${request.target} `
            + `(activation ${duplicate.id}, holder ${duplicate.holderId ?? 'unknown'}); cancel it before starting another trial`,
        )
      }
      const before = log.events().length
      const event = Date.now()
      const activationId = globalThis.crypto.randomUUID()
      await log.append('capability/preview', {
        activationId,
        capabilityId: request.capabilityId,
        packageHash,
        scope: request.scope,
        target: request.target,
        stateNamespace: `${request.capabilityId}@preview:${activationId}`,
        createdBy: request.createdBy,
        holderId: request.holderId,
        expiresAt: event + (request.leaseMs ?? leaseMs),
      })
      await commit(before)
      const created = fold().activations.find((record) => record.id === activationId)
      if (created === undefined) throw new Error(`preview ${activationId} was appended but not found by fold`)
      return created
    }),
    keep: async (request) => await run(async () => {
      assertOpen()
      if (request.actor !== 'user') {
        throw new CapabilityHostError('keep-requires-user', 'only a user can keep a preview')
      }
      if (request.origin !== 'explicit') {
        throw new CapabilityHostError(
          'keep-requires-explicit-consent',
          'an approval flag cannot promote a preview; keeping needs an explicit user request',
        )
      }
      await settleExpired()
      const record = livePreviewOf(request.id, 'keep-not-preview')
      const previous = fold().activations.find((entry) => entry.status === 'active'
        && entry.scope === record.scope
        && entry.target === record.target
        && entry.capabilityId === record.capabilityId)
      const before = log.events().length
      await log.append('capability/keep', {
        activationId: record.id,
        actor: 'user',
        ...(previous === undefined ? {} : { previousId: previous.id }),
      })
      await commit(before)
      return fold().activations.find((entry) => entry.id === record.id)!
    }),
    cancel: async (request) => await run(async () => {
      assertOpen()
      await settleExpired()
      const record = livePreviewOf(request.id, 'cancel-not-preview')
      const before = log.events().length
      await log.append('capability/cancel', {
        activationId: record.id,
        actor: request.actor,
        reason: request.reason ?? `${request.actor}-cancelled`,
      })
      await commit(before)
      return fold().activations.find((entry) => entry.id === record.id)!
    }),
    sweep: async () => await run(async () => {
      assertOpen()
      return await settleExpired()
    }),
    get: async (id) => await run(async () => {
      assertOpen()
      await settleExpired()
      return fold().activations.find((record) => record.id === id)
    }),
    active: async (filter) => await run(async () => {
      assertOpen()
      await settleExpired()
      return Object.freeze(filterActivations(fold().activations, { ...filter, status: 'active' }))
    }),
    previews: async (filter) => await run(async () => {
      assertOpen()
      await settleExpired()
      return Object.freeze(filterActivations(fold().activations, { ...filter, status: 'preview' }))
    }),
    history: async () => await run(async () => {
      assertOpen()
      return Object.freeze([...fold().activations])
    }),
    expired: async (filter) => await run(async () => {
      assertOpen()
      await settleExpired()
      return Object.freeze(filterSettlements(fold().settlements, { ...filter, outcome: 'expired' }))
    }),
    settlements: async (filter) => await run(async () => {
      assertOpen()
      await settleExpired()
      return Object.freeze(filterSettlements(fold().settlements, filter ?? {}))
    }),
    state: async () => await run(async () => {
      assertOpen()
      await settleExpired()
      const current = fold()
      return {
        serverTime: Date.now(),
        leaseMs,
        attached: [...holders],
        active: Object.freeze(filterActivations(current.activations, { status: 'active' })),
        previews: Object.freeze(filterActivations(current.activations, { status: 'preview' })),
        settlements: current.settlements,
        expired: Object.freeze(filterSettlements(current.settlements, { outcome: 'expired' })),
      }
    }),
    states: {
      read: async (capabilityId, scope, sessionId, namespace) => {
        assertOpen()
        const state = fold().states.get(stateKeyOf(capabilityId, scope, sessionId, namespace))
        return state === undefined ? { version: 0, value: undefined } : { version: state.version, value: state.value }
      },
      write: async (capabilityId, scope, sessionId, value, expectedVersion, namespace) => await run(async () => {
        assertOpen()
        const key = stateKeyOf(capabilityId, scope, sessionId, namespace)
        const current = fold().states.get(key)
        if (expectedVersion !== (current?.version ?? 0)) {
          throw new CapabilityHostError(
            'state-conflict',
            `state ${key} is at version ${current?.version ?? 0}, caller expected ${expectedVersion}`,
          )
        }
        const before = log.events().length
        const version = (current?.version ?? 0) + 1
        await log.append('capability/state', { key, version, value })
        await commit(before)
        return version
      }),
    },
    inheritRecord: async (fromTarget, toTarget) => await run(async () => {
      assertOpen()
      if (fromTarget === '' || toTarget === '') {
        throw new CapabilityHostError('invalid-request', 'fromTarget and toTarget must be non-empty record ids')
      }
      if (fromTarget === toTarget) {
        throw new CapabilityHostError('invalid-request', 'fork source and target must be different records')
      }
      const source = fold().activations.filter((record) => record.status === 'active'
        && record.scope === 'conversation'
        && record.target === fromTarget)
      const before = log.events().length
      const taken = new Set(fold().activations
        .filter((record) => record.status === 'active' && record.target === toTarget)
        .map((record) => record.capabilityId))
      let appended = 0
      for (const record of source) {
        if (taken.has(record.capabilityId)) continue
        taken.add(record.capabilityId)
        appended += 1
        await log.append('capability/inherit', {
          activationId: globalThis.crypto.randomUUID(),
          capabilityId: record.capabilityId,
          packageHash: record.packageHash,
          scope: 'conversation',
          target: toTarget,
          stateNamespace: `${record.capabilityId}@conversation:${toTarget}`,
          createdBy: record.createdBy,
          inheritedFrom: record.id,
        })
      }
      if (appended === 0 || log.events().length === before) return Object.freeze([])
      await commit(before)
      return Object.freeze(fold().activations.filter((record) => record.status === 'active'
        && record.target === toTarget))
    }),
    retireRecord: async (target, reason) => await run(async () => {
      assertOpen()
      if (target === '') throw new CapabilityHostError('invalid-request', 'target must be a non-empty record id')
      if (reason === '') throw new CapabilityHostError('invalid-request', 'reason must be non-empty')
      const live = fold().activations.filter((record) => record.scope === 'conversation'
        && record.target === target
        && record.status !== 'inactive')
      if (live.length === 0) return Object.freeze([])
      const before = log.events().length
      for (const record of live) {
        await log.append('capability/retire', { activationId: record.id, reason })
      }
      await commit(before)
      const ids = new Set(live.map((record) => record.id))
      return Object.freeze(fold().settlements.filter((row) => ids.has(row.activationId) && row.outcome === 'retired'))
    }),
    recordAction: async (action) => await run(async () => {
      assertOpen()
      const before = log.events().length
      await log.append('capability/action', action)
      await commit(before)
    }),
    onEvent: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    close: async () => await run(async () => {
      if (closed) return Object.freeze([])
      const live = fold().activations.filter((record) => record.status === 'preview')
      for (const record of live) {
        await log.append('capability/detach', {
          activationId: record.id,
          holderId: record.holderId ?? 'unknown',
          reason: 'host-shutdown',
        })
      }
      if (live.length > 0) await log.flush()
      const after = fold()
      const ids = new Set(live.map((record) => record.id))
      closed = true
      listeners.clear()
      holders.clear()
      await log.close()
      return Object.freeze(after.settlements.filter((row) => ids.has(row.activationId)))
    }),
  }
}

/** daemon 发现信息。 */
export interface CapabilityDaemonDiscovery {
  /** 本地 API 根地址。 */
  readonly url: string
  /** 拥有 daemon 的进程 id。 */
  readonly pid: number
}

/**
 * 读 daemon 的发现文件；没有 daemon 时为 undefined。
 * @param home - harness home。
 * @returns daemon 地址与 pid。
 */
export async function discoverCapabilityDaemon(home: string): Promise<CapabilityDaemonDiscovery | undefined> {
  const file = join(home, 'records', 'daemon.json')
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as { url?: unknown; pid?: unknown }
    if (typeof parsed.url !== 'string' || parsed.url === '' || typeof parsed.pid !== 'number') return undefined
    return { url: parsed.url, pid: parsed.pid }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * 写 daemon 发现文件；由传输层在监听成功后调用。
 * @param home - harness home。
 * @param info - 地址与 pid。
 */
export async function publishCapabilityDaemon(home: string, info: CapabilityDaemonDiscovery): Promise<void> {
  const file = join(home, 'records', 'daemon.json')
  await mkdir(join(home, 'records'), { recursive: true })
  await writeFileAtomic(file, `${JSON.stringify({ url: info.url, pid: info.pid })}\n`, { permissions: 0o600 })
}

/**
 * 删除 daemon 发现文件。
 * @param home - harness home。
 */
export async function unpublishCapabilityDaemon(home: string): Promise<void> {
  await unlink(join(home, 'records', 'daemon.json')).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  })
}
