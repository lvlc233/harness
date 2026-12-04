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
import type { Record } from '@new-harness/record'

/** 会话元数据；随会话头一起持久化。 */
export interface SessionMeta {
  /** 显示标题。 */
  readonly title?: string
  /** 创建时间（epoch 毫秒）。 */
  readonly createdAt?: number
  /** 创建会话时使用的 agent 模式名。 */
  readonly preset?: string
  /** 创建会话时使用的 provider。 */
  readonly provider?: string
  /** 创建会话时使用的模型。 */
  readonly model?: string
  /** 父会话 id；subagent 子会话使用。 */
  readonly parent?: string
}

/** 打开或恢复出来的会话。 */
export interface OpenedSession {
  /** 会话 record。 */
  readonly record: Record
  /** 会话 id，同时也是 record id。 */
  readonly sessionId: string
  /** 这次是新建还是恢复。 */
  readonly created: boolean
}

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
