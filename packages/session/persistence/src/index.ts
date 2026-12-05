/**
 * 会话持久化 seam：`ctx.sessionPersistence` 的 service definition。
 *
 * 消费方只依赖这里的类型与方法；具体后端（JSONL、数据库、内存）各自实现同一
 * 个抽象类。`OpenedSession` 故意不带文件路径——文件是 JSONL 后端的细节。
 *
 * @module @new-harness/session-persistence
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'
import type { Record as RecordLog } from '@new-harness/record'

/**
 * 会话头里冻结的构成模式骨架节点。
 *
 * 只用于展示与审计；恢复会话仍按当前配置面解析模式，不拿这份快照重建。
 * 字段与模式文件的节点一致，全部可省，未知字段不参与读取。
 */
export interface SessionSkeletonNode {
  /** 节点 id。 */
  readonly id: string
  /** 节点类型。 */
  readonly kind: string
  /** 下一节点 id。 */
  readonly next?: string
  /** 节点级 provider。 */
  readonly provider?: string
  /** 节点级模型。 */
  readonly model?: string
  /** think/gate 的提示词。 */
  readonly prompt?: string
  /** gate 的路由表。 */
  readonly routes?: Readonly<Record<string, string>>
  /** 节点级工具 allow/deny。 */
  readonly tools?: { readonly allow?: readonly string[]; readonly deny?: readonly string[] }
  /** 节点级步数上限。 */
  readonly maxSteps?: number
}

/**
 * 会话级 token 预算。
 *
 * 预算是**会话累计**语义：从会话开头的所有模型调用用量（`assistant/message` 与
 * `assistant/attempt` 里的 `usage`）累加，超过任一上限即让当前轮失败。只给
 * `maxTotalTokens` 时按输入+输出合计判断；给了分项上限就逐项判断，任一项超限都
 * 算超预算。
 */
export interface SessionBudget {
  /** 输入 token 上限；省略表示不单独限制输入。 */
  readonly maxInputTokens?: number
  /** 输出 token 上限；省略表示不单独限制输出。 */
  readonly maxOutputTokens?: number
  /** 输入+输出合计上限；必填，且大于 0。 */
  readonly maxTotalTokens: number
}

/**
 * 校验并冻结一份预算。
 *
 * 只认三个字段；`maxTotalTokens` 必填且为正整数，分项上限可省略但必须是正整数。
 * 未知字段直接拒绝——预算拼错不能被静默忽略。
 * @param value - 会话头或调用方给的原始值。
 * @returns 冻结的预算。
 */
export function normalizeSessionBudget(value: unknown): SessionBudget {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('budget must be an object with maxTotalTokens')
  }
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== 'maxInputTokens' && key !== 'maxOutputTokens' && key !== 'maxTotalTokens') {
      throw new Error(`budget has unknown field "${key}"; expected maxInputTokens, maxOutputTokens or maxTotalTokens`)
    }
  }
  const readLimit = (key: string): number | undefined => {
    const raw = record[key]
    if (raw === undefined) return undefined
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
      throw new Error(`budget.${key} must be a positive integer`)
    }
    return raw
  }
  const maxInputTokens = readLimit('maxInputTokens')
  const maxOutputTokens = readLimit('maxOutputTokens')
  const maxTotalTokens = readLimit('maxTotalTokens')
  if (maxTotalTokens === undefined) throw new Error('budget.maxTotalTokens is required')
  return Object.freeze({
    ...(maxInputTokens === undefined ? {} : { maxInputTokens }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    maxTotalTokens,
  })
}

/** 会话元数据；随会话头一起持久化。 */
export interface SessionMeta {
  /** 显示标题。 */
  readonly title?: string
  /** 创建时间（epoch 毫秒）。 */
  readonly createdAt?: number
  /** 创建会话时使用的 agent 模式名。 */
  readonly preset?: string
  /** 创建会话时冻结的骨架快照；省略表示默认 react。 */
  readonly skeleton?: readonly SessionSkeletonNode[]
  /** 会话当前使用的 provider；创建时写入，切换模型选择时更新。 */
  readonly provider?: string
  /** 会话当前使用的模型；创建时写入，切换模型选择时更新。 */
  readonly model?: string
  /**
   * 会话级推理力度；只在用户显式选择后写入，省略时走配置面默认值。
   *
   * 与 `provider` / `model` 一起构成恢复用的模型选择；节点级 provider/model
   * 仍然优先于它。
   */
  readonly reasoningEffort?: string
  /** 父会话 id；subagent 子会话使用。 */
  readonly parent?: string
  /**
   * 计划模式是否激活。
   *
   * 会话级状态：`Harness.setPlanMode()` 写回这里，恢复与 fork 都带着它。只在
   * 会话进入过计划模式后出现；`false` 表示主动退出过。
   */
  readonly plan?: boolean
  /**
   * 会话级 token 预算。
   *
   * 只在用户/宿主显式设置后出现；恢复与 fork 都带着它。判断语义见
   * {@link SessionBudget}（会话累计）。省略表示不设预算、行为与旧版一致。
   */
  readonly budget?: SessionBudget
}

/** 打开或恢复出来的会话。 */
export interface OpenedSession {
  /** 会话 record。 */
  readonly record: RecordLog
  /** 会话 id，同时也是 record id。 */
  readonly sessionId: string
  /** 这次是新建还是恢复。 */
  readonly created: boolean
}

// 悬空工具调用的修复实现在 record 包：loop 与持久化后端共用同一份语义。
export { repairDanglingToolCalls } from '@new-harness/record'
export type { RepairedToolCall } from '@new-harness/record'

/**
 * 会话持久化 provider 的接口。
 */
export abstract class SessionPersistenceService extends Service {
  /**
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'sessionPersistence')
  }

  /**
   * 打开一个会话；给定 id 且已有会话时恢复，否则新建。
   * @param sessionId - 可选的会话 id。
   * @returns 打开的会话。
   */
  abstract open(sessionId?: string): Promise<OpenedSession>

  /**
   * 设置会话显示标题。
   * @param sessionId - 会话 id。
   * @param title - 标题文本。
   * @returns 写入完成时 resolve。
   */
  abstract setTitle(sessionId: string, title: string): Promise<void>

  /**
   * 合并写入会话元数据。
   * @param sessionId - 会话 id。
   * @param patch - 要覆盖的字段。
   * @returns 写入完成时 resolve。
   */
  abstract updateMeta(sessionId: string, patch: Partial<SessionMeta>): Promise<void>

  /**
   * 找最近修改过的会话。
   * @returns 会话 id；没有会话时为 undefined。
   */
  abstract latest(): Promise<string | undefined>

  /**
   * 列出全部会话 id。
   * @returns 按修改时间从新到旧的会话 id。
   */
  abstract list(): Promise<readonly string[]>

  /**
   * 等待所有待写入落盘。
   * @returns 全部写入完成时 resolve。
   */
  abstract flush(): Promise<void>
}

declare module 'cordis' {
  interface Context {
    /** 由具体 provider 提供的会话持久化服务。 */
    sessionPersistence: SessionPersistenceService
  }
}
