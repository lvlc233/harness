/**
 * 归属关系的词汇：边、种类、错误码，以及连接被拒绝时抛出的错误。
 *
 * 这里只有形状；图、形状校验、派生查询与事件在 `index.ts`。一条关系是第三方
 * 持有的一条边，不是节点：本包不知道 agent 是否还活着，也不负责销毁它们。
 *
 * @module @new-harness/agent-relation/types
 */

import type { AgentId } from '@new-harness/agent'

/** 归属关系的种类；当前只有父子归属这一种。 */
export type AgentRelationKind = 'owner'

/** 一条归属边：谁拥有谁、什么时候建立，以及建立方附带的数据。 */
export interface AgentRelation {
  /** 关系种类。 */
  readonly kind: AgentRelationKind
  /** 父 agent 身份。 */
  readonly parent: AgentId
  /** 子 agent 身份。 */
  readonly child: AgentId
  /** 建立时间（毫秒时间戳）。 */
  readonly at: number
  /** 建立方附带的数据；原样保存，不解释内容。 */
  readonly meta?: Readonly<Record<string, unknown>>
}

/** {@link AgentRelationError} 携带的稳定错误码。 */
export type AgentRelationErrorCode = 'RELATION_SELF' | 'RELATION_DUPLICATE_PARENT' | 'RELATION_CYCLE'

/** 归属图拒绝一次连接时抛出的错误；错误码是稳定契约。 */
export class AgentRelationError extends Error {
  /** 引发该错误的机器可读原因。 */
  readonly code: AgentRelationErrorCode

  /**
   * @param code - 引发该错误的机器可读原因。
   * @param message - 人类可读的说明。
   */
  constructor(code: AgentRelationErrorCode, message: string) {
    super(message)
    this.name = 'AgentRelationError'
    this.code = code
  }
}
