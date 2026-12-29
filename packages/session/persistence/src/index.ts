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
 * 会话级 token 预算。
 *
 * 预算是**会话累计**语义：从会话开头的所有真实调用用量（`assistant/attempt` 里的
 * `usage`）累加，超过任一上限即让当前轮失败。只给 `maxTotalTokens` 时按输入+输出
 * 合计判断；给了分项上限就逐项判断，任一项超限都算超预算。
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
  /** 是否在会话目录中置顶，与 pinnedMode 无关。 */
  readonly pinned?: boolean
  /** 创建时间（epoch 毫秒）。 */
  readonly createdAt?: number
  /** 会话当前使用的 provider；创建时写入，切换模型选择时更新。 */
  readonly provider?: string
  /** 会话当前使用的模型；创建时写入，切换模型选择时更新。 */
  readonly model?: string
  /**
   * 会话级推理力度；只在用户显式选择后写入，省略时走配置面默认值。
   *
   * 与 `provider` / `model` 一起构成恢复用的模型选择。
   */
  readonly reasoningEffort?: string
  /**
   * 会话创建/切换时使用的 Agent 模式 id。
   *
   * 恢复会话时它是比入口默认更具体的一层：入口显式给出 `mode` 时以入口为准，
   * 没有显式模式时沿用这里的值；两者都没有才回落到缺省模式。
   */
  readonly mode?: string
  /**
   * 用户显式固定的模式 id；存在时消息不再经过路由，直接进入这个模式。
   *
   * 只有用户显式切换方式能设置（切换成功即固定）；“跟随系统选择”清掉它。
   */
  readonly pinnedMode?: string
  /** 父会话 id；subagent 子会话使用。 */
  readonly parent?: string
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

/** `open()` 的选项。 */
export interface OpenSessionOptions {
  /**
   * 会话文件必须已经存在。
   *
   * 恢复（resume）指定了一个具体 id 时用：找不到文件就报错，而不是悄悄新建
   * 一个同 id 的空会话。命名新会话（不给 resume）不要打开它。
   */
  readonly mustExist?: boolean
  /**
   * 从本进程内的另一个持久化服务接管这个会话的写权。
   *
   * 一个会话文件同一时刻只有一个写者（编号权唯一）。默认情况下第二个实例
   * `open()` 同一个 id 直接失败；重建 harness（重载 profile、切换模式）要接同一个
   * 会话时显式给出上一个持有者，交接在它的串行链排空之后发生，record 带着已提交
   * 的日志与 seq 一起过去，不重建、不重新编号。
   */
  readonly takeOver?: SessionPersistenceService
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
   * @param options - 打开选项；`mustExist` 用于 resume 指定 id 的场景。
   * @returns 打开的会话。
   */
  abstract open(sessionId?: string, options?: OpenSessionOptions): Promise<OpenedSession>

  /**
   * 把一个会话的写权交给本进程内的另一个持久化服务。
   *
   * 交接排在串行链上：此前入队的提交全部走完之后才换归属，此后本服务不再写这个
   * 会话（`updateMeta` / `setTitle` 对它报错），也交出它在本服务里登记的 record。
   * 跨进程的文件租约不动——同进程交接 pid 相同。
   * @param sessionId - 要交出的会话 id。
   * @param to - 接收写权的服务；必须是同一种后端的另一个实例。
   * @returns 交接完成时 resolve。
   */
  abstract handOver(sessionId: string, to: SessionPersistenceService): Promise<void>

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
