/**
 * 能力激活的 host 词汇：租约/结算记录，以及写进 record 的 capability 事件。
 *
 * capability 事件是幂等的追加事实：preview / keep / cancel / expire / detach
 * 描述租约的生死，action / state 描述能力动作与状态写入。激活记录、结算与状态
 * 全部由这些事件 fold 出来，没有第二份存储。
 *
 * @module @new-harness/capability-runtime/events
 */

import type { RecordEventMap } from '@new-harness/record'

/** 按事件类型取 capability 负载；供实现方复用同一张声明表。 */
export type CapabilityEventDataOf<T extends keyof RecordEventMap> = RecordEventMap[T]

/** 激活范围。 */
export type ActivationScope = 'conversation' | 'home' | 'application'

/** 激活状态：preview 是租约；active 正在生效；inactive 是历史。 */
export type ActivationStatus = 'preview' | 'active' | 'inactive'

/** 谁发起了这次激活。 */
export type ActivationActor = 'user' | 'agent'

/** 租约结束的四种结果。 */
export type LeaseOutcome = 'kept' | 'cancelled' | 'expired' | 'detached' | 'retired' | 'replaced'

/** 租约结束的归属：用户、agent，或 host 自己（到期/壳消失/宿主关闭）。 */
export type LeaseActor = ActivationActor | 'host'

/** 一条 preview 租约的结束事实。 */
export interface LeaseEnd {
  /** 结束方式。 */
  readonly outcome: LeaseOutcome
  /** 结束时间（毫秒）。 */
  readonly at: number
  /** 谁让它结束的。 */
  readonly actor: LeaseActor
  /** 结束原因，写给人读，例如 lease-expired / holder-detached。 */
  readonly reason: string
}

/** 一条激活记录；由 capability 事件 fold 得到。 */
export interface ActivationRecord {
  /** 激活唯一 id。 */
  readonly id: string
  /** 能力包 id。 */
  readonly capabilityId: string
  /** 能力包内容哈希；同一个 id 不同哈希是不同内容。 */
  readonly packageHash: string
  /** 生效范围。 */
  readonly scope: ActivationScope
  /** 范围目标：conversation 是 record id。 */
  readonly target: string
  /** 状态命名空间；preview 与 live 不共享。 */
  readonly stateNamespace: string
  /** 创建时间（毫秒），来自 preview 事件的 record 时间。 */
  readonly createdAt: number
  /** 发起者。 */
  readonly createdBy: ActivationActor
  /** 当前状态。 */
  readonly status: ActivationStatus
  /** keep 时被替换的 active 记录 id；没有时为 undefined。 */
  readonly previousId?: string
  /** 租约到期时间（毫秒）；preview 记录必带，active 记录不带。 */
  readonly expiresAt?: number
  /** 持有这条 preview 的壳标识；preview 记录必带，active 记录不带。 */
  readonly holderId?: string
  /** 租约结束事实；preview 记录还没有结束时不带。 */
  readonly leaseEnd?: LeaseEnd
}

/** 一条结算结果：租约结束事实加上它属于哪条激活。 */
export interface SettlementRow {
  /** 激活 id。 */
  readonly activationId: string
  /** 能力包 id。 */
  readonly capabilityId: string
  /** 生效范围。 */
  readonly scope: ActivationScope
  /** 范围目标。 */
  readonly target: string
  /** 结束方式。 */
  readonly outcome: LeaseOutcome
  /** 结束时间（毫秒）。 */
  readonly at: number
  /** 谁让它结束的。 */
  readonly actor: LeaseActor
  /** 结束原因。 */
  readonly reason: string
}

/** 一条已记录的能力动作。 */
export interface CapabilityAction {
  /** 动作所属激活 id。 */
  readonly activationId: string
  /** 动作所属能力 id。 */
  readonly capabilityId: string
  /** 动作 id。 */
  readonly actionId: string
  /** 动作回执状态。 */
  readonly status: 'done' | 'denied' | 'failed' | 'confirmation_required'
  /** 动作回执正文；没有时省略。 */
  readonly receipt?: string
  /** 动作写出的状态版本；没有写状态时省略。 */
  readonly stateVersion?: number
  /** 失败时的错误码；成功时省略。 */
  readonly error?: string
}

/** `capability/preview` 事件：开出一条 trial 租约。 */
export interface PreviewEventData {
  /** 激活 id；后续 keep/cancel/expire/detach 用它指同一个租约。 */
  readonly activationId: string
  /** 能力包 id。 */
  readonly capabilityId: string
  /** 能力包内容哈希。 */
  readonly packageHash: string
  /** 生效范围。 */
  readonly scope: ActivationScope
  /** 范围目标：conversation 是 record id。 */
  readonly target: string
  /** preview 自己的状态命名空间。 */
  readonly stateNamespace: string
  /** 发起者。 */
  readonly createdBy: ActivationActor
  /** 持有这条租约的壳标识。 */
  readonly holderId: string
  /** 到期时间（毫秒）。 */
  readonly expiresAt: number
}

/** `capability/keep` 事件：把 trial 保留成长期激活。 */
export interface KeepEventData {
  /** 被保留的 preview 激活 id。 */
  readonly activationId: string
  /** 保留者；只有 user 可以保留。 */
  readonly actor: ActivationActor
  /** 被替换的旧 active 激活 id；没有旧 active 时省略。 */
  readonly previousId?: string
}

/** `capability/cancel` 事件：放弃一条 live preview。 */
export interface CancelEventData {
  /** 被取消的 preview 激活 id。 */
  readonly activationId: string
  /** 取消者。 */
  readonly actor: ActivationActor
  /** 结束原因。 */
  readonly reason: string
}

/** `capability/expire` 事件：租约到期结算。 */
export interface ExpireEventData {
  /** 到期的 preview 激活 id。 */
  readonly activationId: string
  /** 结束原因。 */
  readonly reason: string
}

/** `capability/detach` 事件：持有壳离开或宿主重启，租约按 detached 结算。 */
export interface DetachEventData {
  /** 被结算的 preview 激活 id。 */
  readonly activationId: string
  /** 离开的壳标识。 */
  readonly holderId: string
  /** 结束原因。 */
  readonly reason: string
}

/** `capability/inherit` 事件：fork 一个 record 时把来源的 conversation 激活复制过来。 */
export interface InheritEventData {
  /** 新激活 id。 */
  readonly activationId: string
  /** 能力包 id。 */
  readonly capabilityId: string
  /** 能力包内容哈希。 */
  readonly packageHash: string
  /** 生效范围；inherit 只用于 conversation。 */
  readonly scope: 'conversation'
  /** 新的 record id。 */
  readonly target: string
  /** 状态命名空间。 */
  readonly stateNamespace: string
  /** 原始发起者。 */
  readonly createdBy: ActivationActor
  /** 来源激活 id；来源 record 删除后仍然可读。 */
  readonly inheritedFrom: string
}

/** `capability/retire` 事件：record 被删除时结束它上面的 conversation 激活。 */
export interface RetireEventData {
  /** 被结束的激活 id。 */
  readonly activationId: string
  /** 结束原因。 */
  readonly reason: string
}

/** `capability/action` 事件：一次能力动作的事实。 */
export type ActionEventData = CapabilityAction

/** `capability/state` 事件：某个状态命名空间的一次写入。 */
export interface StateEventData {
  /** 状态 key：`<capabilityId>:<scope>:<sessionId>[:<namespace>]`。 */
  readonly key: string
  /** 状态版本，从 1 开始，每个 key 单调递增。 */
  readonly version: number
  /** 写入后的完整状态；必须是无损 JSON。 */
  readonly value: unknown
}

declare module '@new-harness/record' {
  interface RecordEventMap {
    /** 开出一条 trial 租约。 */
    'capability/preview': PreviewEventData
    /** 把 trial 保留成长期激活。 */
    'capability/keep': KeepEventData
    /** 放弃一条 live preview。 */
    'capability/cancel': CancelEventData
    /** 租约到期结算。 */
    'capability/expire': ExpireEventData
    /** 持有壳离开或宿主重启，租约按 detached 结算。 */
    'capability/detach': DetachEventData
    /** fork 时继承来源 record 的 conversation 激活。 */
    'capability/inherit': InheritEventData
    /** record 被删除时结束它上面的 conversation 激活。 */
    'capability/retire': RetireEventData
    /** 一次能力动作的事实。 */
    'capability/action': ActionEventData
    /** 某个状态命名空间的一次写入。 */
    'capability/state': StateEventData
  }
}

/** 全部 capability 事件类型；fold 只认这些。 */
export const CAPABILITY_EVENT_TYPES = Object.freeze([
  'capability/preview',
  'capability/keep',
  'capability/cancel',
  'capability/expire',
  'capability/detach',
  'capability/inherit',
  'capability/retire',
  'capability/action',
  'capability/state',
] as const)

/** capability 事件类型。 */
export type CapabilityEventType = typeof CAPABILITY_EVENT_TYPES[number]

/**
 * 判断一个事件类型是不是 capability 事件。
 * @param type - record 事件类型。
 * @returns 属于 {@link CAPABILITY_EVENT_TYPES} 时为 true。
 */
export function isCapabilityEventType(type: string): type is CapabilityEventType {
  return (CAPABILITY_EVENT_TYPES as readonly string[]).includes(type)
}

/** 列激活的过滤条件；字段缺省表示不过滤。 */
export interface ActivationFilter {
  /** 只列该范围。 */
  readonly scope?: ActivationScope
  /** 只列该目标。 */
  readonly target?: string
  /** 只列该状态。 */
  readonly status?: ActivationStatus
  /** 只列该能力。 */
  readonly capabilityId?: string
}

/** 列结算结果的过滤条件；字段缺省表示不过滤。 */
export interface SettlementFilter {
  /** 只列该结果。 */
  readonly outcome?: LeaseOutcome
  /** 只列该能力。 */
  readonly capabilityId?: string
  /** 只列该范围。 */
  readonly scope?: ActivationScope
  /** 只列该目标。 */
  readonly target?: string
  /** 只列该时间点及之后结束的。 */
  readonly since?: number
}
