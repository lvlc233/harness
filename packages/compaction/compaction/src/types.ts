/**
 * compaction 包的公共词汇：配置形状、解析后的生效策略、稳定错误、历史条目，
 * 以及 Service 的输入与输出。
 *
 * 行为在各自的纯函数模块里（`config.ts`、`capacity.ts`、`selection.ts`、
 * `prune.ts`、`summary.ts`）；Service 在 `service.ts`。
 *
 * @module @new-harness/compaction/types
 */

import type { LlmCallControls, LlmMessage, ModelRoute } from '@new-harness/llm'
import type { Message, RecordEvent, RecordSeq, TokenUsage } from '@new-harness/record'

/** 一次压缩的触发来源。 */
export type CompactionTrigger = 'pressure' | 'overflow' | 'manual'

/** 摘要路由的配置；`provider` 与 `model` 必须同给或同缺。 */
export interface CompactionSummaryConfig {
  /** 摘要模型所属 provider；缺省时用当步路由。 */
  readonly provider?: string
  /** 摘要模型名；缺省时用当步路由。 */
  readonly model?: string
  /** 摘要输出上限；默认 2048。 */
  readonly maxTokens?: number
  /** 摘要模型窗口声明；只服务摘要路由的发送预算。 */
  readonly contextWindow?: number
}

/** `modelPolicies` 里一条按 provider/model 精确匹配的覆盖。 */
export interface CompactionModelPolicyConfig {
  /** 覆盖针对的 provider。 */
  readonly provider: string
  /** 覆盖针对的 model。 */
  readonly model: string
  /** 该模型的窗口声明。 */
  readonly contextWindow?: number
  /** 该模型的策略预算。 */
  readonly historyBudgetTokens?: number
  /** 该模型的触发比例。 */
  readonly thresholdRatio?: number
  /** 该模型的输出预留。 */
  readonly headroomTokens?: number
  /** 该模型固定保留的原文 token。 */
  readonly retainTokens?: number
  /** 该模型按比例保留的原文 token。 */
  readonly retainRatio?: number
  /** 该模型的修剪阈值；0 表示关闭修剪。 */
  readonly pruneTokens?: number
}

/** 挂载期接受的 compaction 配置。 */
export interface CompactionConfig {
  /** 全局模型窗口声明；`modelPolicies` 可按模型覆盖。适配器声明优先。 */
  readonly contextWindow?: number
  /** 策略预算：不冒充模型窗口；默认 32000（由 profile 行给出）。 */
  readonly historyBudgetTokens?: number
  /** 触发比例，默认 0.8。 */
  readonly thresholdRatio?: number
  /** 输出与安全余量，默认 8192。 */
  readonly headroomTokens?: number
  /** 固定保留的原文 token；与 `retainRatio` 互斥。 */
  readonly retainTokens?: number
  /** 按比例保留的原文 token，默认 0.16。 */
  readonly retainRatio?: number
  /** 单条 tool 结果超过这个 token 数就修剪；0 关闭修剪，默认 2048。 */
  readonly pruneTokens?: number
  /** 修剪预算里留给开头的比例，默认 0.75。 */
  readonly pruneHeadRatio?: number
  /** 摘要路由与输出上限。 */
  readonly summary?: CompactionSummaryConfig
  /** 默认 true；false 只保留手动入口。 */
  readonly auto?: boolean
  /** 按 provider/model 精确匹配的覆盖；重复项在挂载期拒绝。 */
  readonly modelPolicies?: readonly CompactionModelPolicyConfig[]
}

/** 生效后的摘要配置。 */
export interface ResolvedSummaryConfig {
  /** 摘要 provider；缺省表示用当步路由。 */
  readonly provider?: string
  /** 摘要模型；缺省表示用当步路由。 */
  readonly model?: string
  /** 摘要输出上限。 */
  readonly maxTokens: number
  /** 摘要模型窗口声明。 */
  readonly contextWindow?: number
}

/** 生效后的一条模型覆盖；缺省字段表示沿用全局值。 */
export interface ResolvedModelPolicy {
  /** 覆盖针对的 provider。 */
  readonly provider: string
  /** 覆盖针对的 model。 */
  readonly model: string
  /** 该模型的窗口声明。 */
  readonly contextWindow?: number
  /** 该模型的策略预算。 */
  readonly historyBudgetTokens?: number
  /** 该模型的触发比例。 */
  readonly thresholdRatio?: number
  /** 该模型的输出预留。 */
  readonly headroomTokens?: number
  /** 该模型固定保留的原文 token。 */
  readonly retainTokens?: number
  /** 该模型按比例保留的原文 token。 */
  readonly retainRatio?: number
  /** 该模型的修剪阈值。 */
  readonly pruneTokens?: number
}

/** 挂载期校验并补默认值后的全局策略。 */
export interface ResolvedCompactionPolicy {
  /** 全局窗口声明。 */
  readonly contextWindow?: number
  /** 全局策略预算。 */
  readonly historyBudgetTokens?: number
  /** 触发比例。 */
  readonly thresholdRatio: number
  /** 输出与安全余量。 */
  readonly headroomTokens: number
  /** 固定保留的原文 token。 */
  readonly retainTokens?: number
  /** 按比例保留的原文 token。 */
  readonly retainRatio: number
  /** 单条 tool 结果修剪阈值；0 关闭。 */
  readonly pruneTokens: number
  /** 修剪预算里留给开头的比例。 */
  readonly pruneHeadRatio: number
  /** 摘要配置。 */
  readonly summary: ResolvedSummaryConfig
  /** 是否允许自动触发。 */
  readonly auto: boolean
  /** 已校验的模型覆盖表。 */
  readonly modelPolicies: readonly ResolvedModelPolicy[]
}

/** `compaction/failed.reason` 的取值集合。 */
export type CompactionFailureReason =
  | 'PRUNE_WRITE_FAILED'
  | 'SUMMARY_TOOLS_UNKNOWN'
  | 'SUMMARY_INPUT_OVER_BUDGET'
  | 'SUMMARY_EMPTY'
  | 'SUMMARY_NOT_SMALLER'
  | 'SUMMARY_FAILED'
  | 'NO_CAPACITY'
  | 'CANCELLED'

/** 稳定错误码：事件里的失败原因，加上四个只走错误面的原因。 */
export type CompactionErrorCode =
  | CompactionFailureReason
  | 'FLUSH_FAILED'
  | 'CAPACITY_TOO_SMALL'
  | 'CONFIG_INVALID'

/** 带稳定错误码的 compaction 失败。 */
export class CompactionError extends Error {
  /** 机器可读的失败原因。 */
  readonly code: CompactionErrorCode
  /** 只进日志的原文（provider 说明等）；不用于用户面。 */
  readonly detail?: string
  /** 这次失败携带的 token 用量（摘要调用可能已计费）。 */
  readonly usage?: TokenUsage

  /**
   * @param code - 稳定失败码。
   * @param message - 人类可读的说明。
   * @param options - 可选原因、日志原文与用量。
   */
  constructor(
    code: CompactionErrorCode,
    message: string,
    options: { readonly cause?: unknown; readonly detail?: string; readonly usage?: TokenUsage } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'CompactionError'
    this.code = code
    if (options.detail !== undefined) this.detail = options.detail
    if (options.usage !== undefined) this.usage = options.usage
  }
}

/** 一条可见的模型消息及其在日志里的位置。 */
export interface MessageEntry {
  /** 派生出来的模型消息。 */
  readonly message: Message
  /** 这条消息的锚点 seq：普通消息是事件 seq，替换消息是跨度起点。 */
  readonly seq: RecordSeq
}

/**
 * Service 需要的历史折叠与渲染能力。
 *
 * 由 record 的 `deriveMessageEntries()` 与 loop 的 `toLlmMessage()` 提供，
 * 装配层注入。compaction 包不自己实现第二份 fold 或投影。
 */
export interface CompactionDeps {
  /**
   * 把日志折叠成带位置的可见消息。
   * @param events - 按 seq 递增的 record 事件。
   * @returns 带锚点 seq 的消息条目。
   */
  readonly deriveEntries: (events: readonly RecordEvent[]) => readonly MessageEntry[]
  /**
   * 把 record 派生消息渲染成 llm 消息。
   * @param message - record 派生消息。
   * @returns 同角色的 llm 消息。
   */
  readonly renderMessage: (message: Message) => LlmMessage
}

/** `compact()` 的调用参数。 */
export interface CompactRequest {
  /** 触发来源。 */
  readonly trigger: CompactionTrigger
  /** 当步路由；缺省时取最后一条 `request/header`。 */
  readonly route?: ModelRoute
  /** 当步生成参数；`prepareCall()` 用它解析输出上限。 */
  readonly controls?: LlmCallControls
  /** 事件身份里的 turn；缺省从日志推导。 */
  readonly turn?: number
  /** 事件身份里的 step；缺省从日志推导。 */
  readonly step?: number
  /** 取消信号。 */
  readonly signal?: AbortSignal
}

/** `compactNow()` 的调用参数。 */
export interface CompactNowOptions {
  /** 空闲时要压的路由；缺省取最后一条 `request/header`。 */
  readonly route?: ModelRoute
  /** 取消信号。 */
  readonly signal?: AbortSignal
}

/** 没有写检查点时的原因。 */
export type CompactionNothingReason =
  | CompactionFailureReason
  | 'auto-disabled'
  | 'no-route'
  | 'no-capacity'
  | 'below-threshold'
  | 'runtime-gate'
  | 'pruned-enough'
  | 'no-safe-boundary'
  | 'nothing-to-compact'
  | 'suppressed'

/** 一次压缩调用的结果；失败在自动路径上是事件加 `nothing`，手动路径上抛错。 */
export type CompactionOutcome =
  | {
    /** 写入了检查点。 */
    readonly outcome: 'applied'
    /** 检查点事件的 seq。 */
    readonly checkpointSeq: RecordSeq
    /** 本次写入的修剪条数。 */
    readonly pruned: number
    /** 跨度内可见消息的文本价。 */
    readonly historyBeforeTokens: number
    /** 检查点消息的文本价。 */
    readonly historyAfterTokens: number
  }
  | {
    /** 没有写入检查点。 */
    readonly outcome: 'nothing'
    /** 原因。 */
    readonly reason: CompactionNothingReason
    /** 已经写入的修剪条数；没有修剪时省略。 */
    readonly pruned?: number
  }
  | {
    /** 被空闲门、互斥或写前再验挡住。 */
    readonly outcome: 'busy'
    /** 挡住的原因。 */
    readonly reason: 'compacting' | 'turn-open' | 'changed'
  }
