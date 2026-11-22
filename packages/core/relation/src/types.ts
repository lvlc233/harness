/**
 * relation 层的领域词汇：关系类型的定义、一条有向关系边的形状、查询选项、
 * 错误码与错误类型。
 *
 * 本模块只声明契约，不拥有任何行为；关系注册表在 `index.ts`。边的两端都是
 * agent 身份，agent 自身不持有任何关系字段。
 *
 * @module @new-harness/relation/types
 */

import type { AgentId } from '@new-harness/agent'

/** 默认关系类型：父子/委派。 */
export const SUB_RELATION = 'sub'

/** workflow 依赖关系类型：一个节点可以有多条入边，但整体必须无环。 */
export const FLOW_RELATION = 'flow'

/**
 * 一种关系类型的定义：它怎么连、允许什么形状。
 *
 * 这是 relation 层"定义"关系的入口；`relate` 只接受已定义的 kind。
 */
export interface RelationKind {
  /** 关系类型名；同一注册表内唯一，非空且不含空白。 */
  readonly name: string
  /**
   * 入边基数：`one` 表示每个目标最多一个来源（父子），`many` 表示不限
   * （workflow 依赖）。缺省 `many`。
   */
  readonly cardinality?: 'one' | 'many'
  /** 是否禁止同 kind 内成环；缺省 false。 */
  readonly acyclic?: boolean
  /** 人类可读的说明，出现在描述与错误消息里。 */
  readonly description?: string
}

/**
 * 一条有向关系边：谁（from）以什么名义（kind）指向谁（to）。
 *
 * 边一旦建立即不可变；`metadata` 用于描述这条边（角色、标签、原因等），
 * 由调用方解释，relation 层只保证它被冻结保存。
 */
export interface Relation {
  /** 边的起点。 */
  readonly from: AgentId
  /** 边的终点。 */
  readonly to: AgentId
  /** 关系类型；必须是已定义的 kind。 */
  readonly kind: string
  /** 建边时记录的 epoch 毫秒时间戳。 */
  readonly at: number
  /** 描述这条边的附加信息；不参与约束与查询。 */
  readonly metadata?: Readonly<Record<string, unknown>>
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
  | 'RELATION_UNKNOWN_KIND'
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
