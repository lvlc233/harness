/**
 * 容量与触发：把适配器声明、部署配置与固定开销收口成一组可判定的数。
 *
 * 两个来源：`W`（适配器声明的窗口优先，配置只补缺）与 `B`（策略预算）。
 * 阈值取两者更早触发的一方，`retainBase` 跟着绑定的来源走；`retain` 再被
 * `stableOverhead` 收口，保证压完确实低于阈值。`stableOverhead` 只含
 * system 与工具声明；瞬态的注入与图片只影响运行期跳过判定，不参与配置合法
 * 性判断。
 *
 * @module @new-harness/compaction/capacity
 */

import type { ModelRoute, ToolSchema } from '@new-harness/llm'
import { estimateTextTokens, estimateToolSchemaTokens } from '@new-harness/llm-token-meter'
import type { RecordEvent } from '@new-harness/record'
import type { ResolvedCompactionPolicy } from './types.ts'
import { CompactionError } from './types.ts'

/** 解析容量时能看到的模型能力子集。 */
export interface CapacityModelInfo {
  /** 上下文窗口；适配器没声明时省略。 */
  readonly contextWindow?: number
  /** 单次输出上限；适配器没声明时省略。 */
  readonly maxOutputTokens?: number
}

/** `resolveCapacity()` 的输入。 */
export interface ResolveCapacityInput {
  /** 该路由生效的策略。 */
  readonly policy: ResolvedCompactionPolicy
  /** 当步路由，只用于错误信息。 */
  readonly route: ModelRoute
  /** 适配器解析出的模型能力。 */
  readonly model?: CapacityModelInfo
  /** `prepareCall()` 给出的输出上限；优先于模型默认输出上限。 */
  readonly maxOutputTokens?: number
  /** 长期固定开销：system 与工具声明。 */
  readonly stableOverhead: number
  /** 溢出模式：保留量固定为 0，不受 `retain <= 0` 校验约束。 */
  readonly overflow?: boolean
}

/** 解析出的容量。 */
export interface Capacity {
  /** 触发阈值。 */
  readonly threshold: number
  /** 压完之后保留的原文 token；溢出模式为 0。 */
  readonly retain: number
  /** 保留量的基数。 */
  readonly retainBase: number
  /** 生效窗口；没有窗口来源时省略。 */
  readonly window?: number
  /** 阈值由哪个来源绑定。 */
  readonly binding: 'window' | 'budget'
}

/** 从 `request/snapshot` 事件里读到的固定开销来源。 */
export interface StableSnapshot {
  /** 最终 system 文本。 */
  readonly system?: string
  /** 当步声明的工具 schema。 */
  readonly tools?: readonly ToolSchema[]
}

/**
 * 计算长期固定开销：system 文本价加工具声明价。
 * @param snapshot - 最近一条有内容的快照。
 * @returns token 数；没有快照时为 0。
 */
export function stableOverheadOf(snapshot: StableSnapshot | undefined): number {
  if (snapshot === undefined) return 0
  const system = typeof snapshot.system === 'string' ? snapshot.system : ''
  return estimateTextTokens(system) + estimateToolSchemaTokens(snapshot.tools)
}

/**
 * 从日志里找最近一条带内容的 `request/snapshot`。
 * @param events - 按 seq 递增的事件。
 * @returns 快照里的 system 与工具 schema；一条内容快照都没有时为 undefined。
 */
export function latestStableSnapshot(events: readonly RecordEvent[]): StableSnapshot | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (event.type !== 'request/snapshot') continue
    const data = event.data as { readonly snapshot?: unknown }
    if (data.snapshot === undefined) continue
    const snapshot = data.snapshot as { readonly system?: unknown; readonly tools?: unknown }
    const rawTools = snapshot.tools
    return Object.freeze({
      ...(typeof snapshot.system === 'string' ? { system: snapshot.system } : {}),
      ...(Array.isArray(rawTools) ? { tools: rawTools as readonly ToolSchema[] } : {}),
    })
  }
  return undefined
}

/**
 * 按冻结的绑定规则解析容量。
 *
 * @param input - 策略、模型能力与固定开销。
 * @returns 阈值与保留量；没有任何容量来源时为 undefined。
 * @throws CompactionError 数值不自洽时为 `CAPACITY_TOO_SMALL`。
 */
export function resolveCapacity(input: ResolveCapacityInput): Capacity | undefined {
  const { policy } = input
  const window = input.model?.contextWindow ?? policy.contextWindow
  const budget = policy.historyBudgetTokens
  const output = input.maxOutputTokens ?? input.model?.maxOutputTokens ?? 0
  const headroom = policy.headroomTokens
  const label = `${input.route.provider}/${input.route.model}`

  if (window !== undefined && window - output - headroom <= 0) {
    throw new CompactionError(
      'CAPACITY_TOO_SMALL',
      `${label}: window ${window} minus output ${output} and headroom ${headroom} is not positive`,
    )
  }

  const windowThreshold = window === undefined
    ? undefined
    : Math.floor(Math.min(window * policy.thresholdRatio, window - output - headroom))
  const windowRetainBase = window === undefined ? undefined : window - output

  let retainBase: number
  let binding: 'window' | 'budget'
  if (windowThreshold !== undefined && budget !== undefined) {
    if (budget <= windowThreshold) {
      retainBase = budget
      binding = 'budget'
    } else {
      retainBase = windowRetainBase!
      binding = 'window'
    }
  } else if (windowThreshold !== undefined) {
    retainBase = windowRetainBase!
    binding = 'window'
  } else if (budget !== undefined) {
    retainBase = budget
    binding = 'budget'
  } else {
    return undefined
  }

  const threshold = binding === 'budget' ? budget! : windowThreshold!
  const retainCandidate = policy.retainTokens ?? Math.floor(retainBase * policy.retainRatio)
  if (input.overflow === true) {
    return Object.freeze({
      threshold,
      retain: 0,
      retainBase,
      ...(window === undefined ? {} : { window }),
      binding,
    })
  }
  const retain = Math.min(retainCandidate, threshold - input.stableOverhead - 1)
  if (threshold <= input.stableOverhead) {
    throw new CompactionError(
      'CAPACITY_TOO_SMALL',
      `${label}: threshold ${threshold} is not above stable overhead ${input.stableOverhead}`,
    )
  }
  if (retain <= 0) {
    throw new CompactionError(
      'CAPACITY_TOO_SMALL',
      `${label}: retain ${retain} (candidate ${retainCandidate}, threshold ${threshold}, `
        + `stable overhead ${input.stableOverhead}) is not positive`,
    )
  }
  if (retain >= threshold) {
    throw new CompactionError(
      'CAPACITY_TOO_SMALL',
      `${label}: retain ${retain} must be below threshold ${threshold}`,
    )
  }
  return Object.freeze({
    threshold,
    retain,
    retainBase,
    ...(window === undefined ? {} : { window }),
    binding,
  })
}
