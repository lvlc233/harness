/**
 * relation 层的领域词汇：一条有向关系边的形状、查询选项、错误码与错误类型。
 *
 * 本模块只声明契约，不拥有任何行为；关系注册表在 `index.ts`。边的两端都是
 * agent 身份，agent 自身不持有任何关系字段。
 *
 * @module @new-harness/relation/types
 */

import type { AgentId } from '@new-harness/agent'

/** 默认关系类型：父子/委派。 */
export const SUB_RELATION = 'sub'

/**
 * 一条有向关系边：谁（from）以什么名义（kind）指向谁（to）。
 *
 * `kind` 是开放字符串：`sub` 有额外的单父与无环约束，其它 kind（如 workflow）
 * 共享同一契约但只做去重。边一旦建立即不可变。
 */
export interface Relation {
  /** 边的起点。 */
  readonly from: AgentId
  /** 边的终点。 */
  readonly to: AgentId
  /** 关系类型；缺省 {@link SUB_RELATION}。 */
  readonly kind: string
  /** 建边时记录的 epoch 毫秒时间戳。 */
  readonly at: number
}

/** `relations()` 的过滤选项。 */
export interface RelationQuery {
  /** 只看某一种关系；缺省返回全部。 */
  readonly kind?: string
  /** 相对锚点 agent 的方向，默认 'out'：从它出发的边。 */
  readonly direction?: 'out' | 'in' | 'both'
}

/** {@link RelationError} 携带的稳定错误码；调用方据此分支，不必解析 message。 */
export type RelationErrorCode =
  | 'RELATION_INVALID'
  | 'RELATION_DUPLICATE'
  | 'RELATION_PARENT_EXISTS'
  | 'RELATION_CYCLE'

/** relation 层抛出的错误都带有稳定的 {@link RelationErrorCode}。 */
export class RelationError extends Error {
  /** 引发该错误的机器可读原因。 */
  readonly code: RelationErrorCode

  /**
   * @param code - 引发该错误的机器可读原因。
   * @param message - 人类可读的说明。
   */
  constructor(code: RelationErrorCode, message: string) {
    super(message)
    this.name = 'RelationError'
    this.code = code
  }
}
