/**
 * Agent 模式的本体类型：能力组织契约，不是拓扑、preset 或 skeleton。
 *
 * 模式只回答三件事：需要哪些能力类型、这些能力按什么方式组织、默认受什么策略
 * 约束。能力实现（provider）、绑定（某次运行选定的实现与参数）、拓扑投影与
 * 数据都不属于模式。
 *
 * @module @new-harness/mode/types
 */

/**
 * 能力类型：抽象契约，不是具体实现。
 *
 * 具体 provider、模型名与工具名一律不写进模式文件；哪些工具、哪个模型属于
 * 绑定层。
 */
export const CAPABILITY_IDS = [
  'model',
  'tools',
  'approval',
  'sandbox',
  'memory',
  'skills',
  'mcp',
  'attachments',
] as const

/** 能力类型 id。 */
export type CapabilityId = (typeof CAPABILITY_IDS)[number]

/**
 * 一项能力需求。
 *
 * `required: true` 表示运行该模式要求这个能力在运行时可用；`false` 表示该模式
 * 接受能力缺席。能力是否被声明（键存在）与它是否必需是两件事。
 */
export interface CapabilityRequirement {
  /** 运行时是否必须提供该能力。 */
  readonly required: boolean
}

/** 一个模式声明的能力需求表；没列出的能力类型视为该模式不需要。 */
export type ModeCapabilities = Readonly<Partial<Record<CapabilityId, CapabilityRequirement>>>

/** 单次推理：一次模型调用，不声明工具面，不允许工具调用。 */
export interface SingleOrganization {
  /** 组织方式判别字段。 */
  readonly kind: 'single'
}

/** 工具循环：一次推理后按模型请求执行工具，直到模型不再请求工具。 */
export interface ToolLoopOrganization {
  /** 组织方式判别字段。 */
  readonly kind: 'tool-loop'
}

/** 顺序组织里的一个阶段。 */
export interface SequencePhase {
  /** 阶段 id；同一模式内唯一。 */
  readonly id: string
  /** 该阶段使用的组织方式；顺序组织只组合单次推理与工具循环。 */
  readonly organization: SingleOrganization | ToolLoopOrganization
}

/** 顺序组织：按声明顺序依次推进阶段。 */
export interface SequenceOrganization {
  /** 组织方式判别字段。 */
  readonly kind: 'sequence'
  /** 阶段列表，至少一个；顺序即执行顺序。 */
  readonly phases: readonly SequencePhase[]
}

/** 组织方式：能力推进的语义，不包含模型、工具或 provider 的具体实例。 */
export type ModeOrganization = SingleOrganization | ToolLoopOrganization | SequenceOrganization

/** 组织方式判别值（非顺序形式）。 */
export type SimpleOrganizationKind = 'single' | 'tool-loop'

/** 模式的默认策略；策略不是组织方式，也不是模式本身。 */
export interface ModePolicies {
  /** 新会话默认是否进入计划；缺省表示不自动进入。 */
  readonly planning?: boolean
}

/**
 * Agent 模式：能力组织契约的文件级形状。
 *
 * `prompt` 是模式正文，装配层把它作为系统提示词的附加段；它不描述拓扑，也不
 * 指定实现。
 */
export interface AgentMode {
  /** 模式 id，也是 `<home>/modes/<id>.md` 的文件名。 */
  readonly id: string
  /** 一句话说明。 */
  readonly description?: string
  /** 追加到系统提示词的正文。 */
  readonly prompt?: string
  /** 需要哪些能力类型。 */
  readonly capabilities: ModeCapabilities
  /** 能力按什么方式组织。 */
  readonly organization: ModeOrganization
  /** 默认策略。 */
  readonly policies?: ModePolicies
}
