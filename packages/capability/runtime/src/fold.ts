/**
 * 从 record 事件 fold 出能力激活、结算与状态。
 *
 * 纯函数：只看传入的事件，不读文件、不缓存。事件是唯一的事实来源，激活记录、
 * 租约结束与状态都从这里算出来；写坏的序列（keep 一条不存在的租约、同一个
 * preview id 出现两次、状态版本跳号）直接报错，不猜、不跳过。
 *
 * @module @new-harness/capability-runtime/fold
 */

import type { RecordEvent } from '@new-harness/record'
import type {
  ActivationActor,
  ActivationRecord,
  ActivationScope,
  CapabilityAction,
  LeaseEnd,
  LeaseOutcome,
  SettlementRow,
} from './events.ts'
import { isCapabilityEventType } from './events.ts'

/** 一个状态命名空间的当前值。 */
export interface FoldedState {
  /** 当前版本；从 1 开始。 */
  readonly version: number
  /** 当前值。 */
  readonly value: unknown
}

/** 一次 fold 的结果。 */
export interface CapabilityFold {
  /** 全部激活记录（含历史）。 */
  readonly activations: readonly ActivationRecord[]
  /** 全部租约结束事实，按结束时间升序。 */
  readonly settlements: readonly SettlementRow[]
  /** 状态 key → 当前值。 */
  readonly states: ReadonlyMap<string, FoldedState>
  /** 全部能力动作事实，按发生顺序。 */
  readonly actions: readonly CapabilityAction[]
}

/** 判断值是否非空字符串。 */
function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/** 判断值是否有限数字。 */
function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** 判断值是否是合法范围。 */
function isScope(value: unknown): value is ActivationScope {
  return value === 'conversation' || value === 'home' || value === 'application'
}

/** 判断值是否是合法发起者。 */
function isActor(value: unknown): value is ActivationActor {
  return value === 'user' || value === 'agent'
}

/**
 * 把事件负载断言成对象。
 * @param type - 事件类型，用于错误信息。
 * @param seq - 事件位置，用于错误信息。
 * @param data - 负载。
 * @returns 负载对象。
 */
function objectOf(type: string, seq: number, data: unknown): Record<string, unknown> {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new Error(`capability record event ${type} at seq ${seq} needs an object payload`)
  }
  return data as Record<string, unknown>
}

/**
 * 生成一条租约结束事实。
 * @param outcome - 结束方式。
 * @param at - 结束时间。
 * @param actor - 归属。
 * @param reason - 原因。
 * @returns 结束事实。
 */
function leaseEnd(outcome: LeaseOutcome, at: number, actor: LeaseEnd['actor'], reason: string): LeaseEnd {
  return { outcome, at, actor, reason }
}

/**
 * 从 record 事件 fold 出激活、结算、状态与动作。
 *
 * 输入里允许出现非 capability 事件（例如同一条 record 里的消息事件）；它们被
 * 忽略，因此这个函数也可以安全地折叠一条混着 capability 事件的对话 record。
 * @param events - 按 seq 顺序的事件。
 * @returns fold 结果。
 */
export function foldCapabilityEvents(events: readonly RecordEvent[]): CapabilityFold {
  const records = new Map<string, ActivationRecord>()
  const order: string[] = []
  const settlements: SettlementRow[] = []
  const states = new Map<string, FoldedState>()
  const actions: CapabilityAction[] = []

  /**
   * 取一条仍活着的 preview；不存在或已结束直接报错。
   * @param type - 事件类型，用于错误信息。
   * @param seq - 事件位置。
   * @param activationId - 目标激活 id。
   * @returns 该 preview 记录。
   */
  const livePreview = (type: string, seq: number, activationId: unknown): ActivationRecord => {
    if (!nonEmpty(activationId)) {
      throw new Error(`capability record event ${type} at seq ${seq} needs a non-empty activationId`)
    }
    const record = records.get(activationId)
    if (record === undefined) {
      throw new Error(`capability record event ${type} at seq ${seq} refers to unknown activation ${activationId}`)
    }
    if (record.status !== 'preview') {
      throw new Error(`capability record event ${type} at seq ${seq} targets activation ${activationId} that is ${record.status}, not a live preview`)
    }
    return record
  }

  /**
   * 用新的记录替换表里的旧记录。
   * @param next - 新记录。
   */
  const replace = (next: ActivationRecord): void => {
    records.set(next.id, next)
  }

  /**
   * 把一条租约结束记入结算表。
   * @param record - 结束后的记录。
   */
  const settle = (record: ActivationRecord): void => {
    const end = record.leaseEnd
    if (end === undefined) throw new Error(`activation ${record.id} ended without a leaseEnd`)
    settlements.push({
      activationId: record.id,
      capabilityId: record.capabilityId,
      scope: record.scope,
      target: record.target,
      outcome: end.outcome,
      at: end.at,
      actor: end.actor,
      reason: end.reason,
    })
  }

  for (const event of events) {
    if (!isCapabilityEventType(event.type)) continue
    const data = objectOf(event.type, event.seq, event.data)
    if (event.type === 'capability/preview') {
      const activationId = data.activationId
      if (!nonEmpty(activationId)) throw new Error(`capability/preview at seq ${event.seq} needs a non-empty activationId`)
      if (records.has(activationId)) {
        throw new Error(`capability/preview at seq ${event.seq} reuses activation id ${activationId}`)
      }
      if (!nonEmpty(data.capabilityId)) throw new Error(`capability/preview at seq ${event.seq} needs a non-empty capabilityId`)
      if (!nonEmpty(data.packageHash)) throw new Error(`capability/preview at seq ${event.seq} needs a non-empty packageHash`)
      if (!isScope(data.scope)) throw new Error(`capability/preview at seq ${event.seq} has an invalid scope`)
      if (!nonEmpty(data.target)) throw new Error(`capability/preview at seq ${event.seq} needs a non-empty target`)
      if (!nonEmpty(data.stateNamespace)) throw new Error(`capability/preview at seq ${event.seq} needs a non-empty stateNamespace`)
      if (!isActor(data.createdBy)) throw new Error(`capability/preview at seq ${event.seq} has an invalid createdBy`)
      if (!nonEmpty(data.holderId)) throw new Error(`capability/preview at seq ${event.seq} needs a non-empty holderId`)
      if (!finite(data.expiresAt) || data.expiresAt <= event.time) {
        throw new Error(`capability/preview at seq ${event.seq} needs expiresAt after the event time`)
      }
      const record: ActivationRecord = {
        id: activationId,
        capabilityId: data.capabilityId,
        packageHash: data.packageHash,
        scope: data.scope,
        target: data.target,
        stateNamespace: data.stateNamespace,
        createdAt: event.time,
        createdBy: data.createdBy,
        status: 'preview',
        expiresAt: data.expiresAt,
        holderId: data.holderId,
      }
      replace(record)
      order.push(record.id)
      continue
    }
    if (event.type === 'capability/keep') {
      const record = livePreview(event.type, event.seq, data.activationId)
      if (!isActor(data.actor)) throw new Error(`capability/keep at seq ${event.seq} has an invalid actor`)
      if (data.actor !== 'user') {
        throw new Error(`capability/keep at seq ${event.seq} must be performed by a user`)
      }
      if (data.previousId !== undefined && !nonEmpty(data.previousId)) {
        throw new Error(`capability/keep at seq ${event.seq} has an invalid previousId`)
      }
      if (record.expiresAt !== undefined && record.expiresAt <= event.time) {
        throw new Error(`capability/keep at seq ${event.seq} keeps an already expired preview ${record.id}`)
      }
      const promoted: ActivationRecord = {
        id: record.id,
        capabilityId: record.capabilityId,
        packageHash: record.packageHash,
        scope: record.scope,
        target: record.target,
        stateNamespace: `${record.capabilityId}@${record.scope}:${record.target}`,
        createdAt: record.createdAt,
        createdBy: record.createdBy,
        status: 'active',
        ...(data.previousId === undefined ? {} : { previousId: data.previousId }),
        leaseEnd: leaseEnd('kept', event.time, 'user', 'user-kept'),
      }
      if (data.previousId !== undefined) {
        const previous = records.get(data.previousId)
        if (previous === undefined) {
          throw new Error(`capability/keep at seq ${event.seq} replaces unknown activation ${data.previousId}`)
        }
        if (previous.status !== 'active') {
          throw new Error(`capability/keep at seq ${event.seq} replaces activation ${data.previousId} that is ${previous.status}, not active`)
        }
        const ended: ActivationRecord = {
          ...previous,
          status: 'inactive',
          leaseEnd: leaseEnd('replaced', event.time, 'user', 'replaced-by-keep'),
        }
        replace(ended)
        settle(ended)
      }
      replace(promoted)
      settle(promoted)
      continue
    }
    if (event.type === 'capability/cancel' || event.type === 'capability/expire' || event.type === 'capability/detach') {
      const record = livePreview(event.type, event.seq, data.activationId)
      if (!nonEmpty(data.reason)) throw new Error(`${event.type} at seq ${event.seq} needs a non-empty reason`)
      let actor: LeaseEnd['actor']
      let outcome: LeaseOutcome
      if (event.type === 'capability/cancel') {
        if (!isActor(data.actor)) throw new Error(`capability/cancel at seq ${event.seq} has an invalid actor`)
        actor = data.actor
        outcome = 'cancelled'
      } else if (event.type === 'capability/expire') {
        actor = 'host'
        outcome = 'expired'
      } else {
        if (!nonEmpty(data.holderId)) throw new Error(`capability/detach at seq ${event.seq} needs a non-empty holderId`)
        actor = 'host'
        outcome = 'detached'
      }
      const ended: ActivationRecord = {
        ...record,
        status: 'inactive',
        leaseEnd: leaseEnd(outcome, event.time, actor, data.reason as string),
      }
      replace(ended)
      settle(ended)
      continue
    }
    if (event.type === 'capability/inherit') {
      const activationId = data.activationId
      if (!nonEmpty(activationId)) throw new Error(`capability/inherit at seq ${event.seq} needs a non-empty activationId`)
      if (records.has(activationId)) {
        throw new Error(`capability/inherit at seq ${event.seq} reuses activation id ${activationId}`)
      }
      if (!nonEmpty(data.capabilityId)) throw new Error(`capability/inherit at seq ${event.seq} needs a non-empty capabilityId`)
      if (!nonEmpty(data.packageHash)) throw new Error(`capability/inherit at seq ${event.seq} needs a non-empty packageHash`)
      if (data.scope !== 'conversation') throw new Error(`capability/inherit at seq ${event.seq} only supports conversation scope`)
      if (!nonEmpty(data.target)) throw new Error(`capability/inherit at seq ${event.seq} needs a non-empty target`)
      if (!nonEmpty(data.stateNamespace)) throw new Error(`capability/inherit at seq ${event.seq} needs a non-empty stateNamespace`)
      if (!isActor(data.createdBy)) throw new Error(`capability/inherit at seq ${event.seq} has an invalid createdBy`)
      if (!nonEmpty(data.inheritedFrom)) throw new Error(`capability/inherit at seq ${event.seq} needs a non-empty inheritedFrom`)
      const inherited: ActivationRecord = {
        id: activationId,
        capabilityId: data.capabilityId,
        packageHash: data.packageHash,
        scope: 'conversation',
        target: data.target,
        stateNamespace: data.stateNamespace,
        createdAt: event.time,
        createdBy: data.createdBy,
        status: 'active',
      }
      replace(inherited)
      order.push(inherited.id)
      continue
    }
    if (event.type === 'capability/retire') {
      if (!nonEmpty(data.activationId)) throw new Error(`capability/retire at seq ${event.seq} needs a non-empty activationId`)
      if (!nonEmpty(data.reason)) throw new Error(`capability/retire at seq ${event.seq} needs a non-empty reason`)
      const record = records.get(data.activationId)
      if (record === undefined) {
        throw new Error(`capability/retire at seq ${event.seq} refers to unknown activation ${data.activationId}`)
      }
      if (record.status === 'inactive') {
        throw new Error(`capability/retire at seq ${event.seq} targets activation ${data.activationId} that already ended`)
      }
      const retired: ActivationRecord = {
        ...record,
        status: 'inactive',
        leaseEnd: leaseEnd('retired', event.time, 'host', data.reason as string),
      }
      replace(retired)
      settle(retired)
      continue
    }
    if (event.type === 'capability/action') {
      if (!nonEmpty(data.activationId)) throw new Error(`capability/action at seq ${event.seq} needs a non-empty activationId`)
      if (!nonEmpty(data.capabilityId)) throw new Error(`capability/action at seq ${event.seq} needs a non-empty capabilityId`)
      if (!nonEmpty(data.actionId)) throw new Error(`capability/action at seq ${event.seq} needs a non-empty actionId`)
      if (data.status !== 'done' && data.status !== 'denied' && data.status !== 'failed' && data.status !== 'confirmation_required') {
        throw new Error(`capability/action at seq ${event.seq} has an invalid status`)
      }
      if (data.receipt !== undefined && typeof data.receipt !== 'string') {
        throw new Error(`capability/action at seq ${event.seq} receipt must be a string when present`)
      }
      if (data.stateVersion !== undefined && !finite(data.stateVersion)) {
        throw new Error(`capability/action at seq ${event.seq} stateVersion must be a finite number when present`)
      }
      if (data.error !== undefined && typeof data.error !== 'string') {
        throw new Error(`capability/action at seq ${event.seq} error must be a string when present`)
      }
      actions.push({
        activationId: data.activationId,
        capabilityId: data.capabilityId,
        actionId: data.actionId,
        status: data.status,
        ...(data.receipt === undefined ? {} : { receipt: data.receipt }),
        ...(data.stateVersion === undefined ? {} : { stateVersion: data.stateVersion }),
        ...(data.error === undefined ? {} : { error: data.error }),
      })
      continue
    }
    // capability/state
    if (!nonEmpty(data.key)) throw new Error(`capability/state at seq ${event.seq} needs a non-empty key`)
    if (!finite(data.version) || !Number.isInteger(data.version) || data.version < 1) {
      throw new Error(`capability/state at seq ${event.seq} needs a positive integer version`)
    }
    if (!('value' in data)) throw new Error(`capability/state at seq ${event.seq} needs a value`)
    const previous = states.get(data.key)
    const expected = (previous?.version ?? 0) + 1
    if (data.version !== expected) {
      throw new Error(`capability/state at seq ${event.seq} writes version ${data.version} to ${data.key}, expected ${expected}`)
    }
    states.set(data.key, { version: data.version, value: data.value })
  }

  return {
    activations: Object.freeze(order.map((id) => records.get(id)!)),
    settlements: Object.freeze(settlements),
    states,
    actions: Object.freeze(actions),
  }
}
