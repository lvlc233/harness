/**
 * compaction service（`ctx.compaction`）：触发判定、修剪、摘要、检查点写入与
 * 手动入口。
 *
 * 自动路径由 loop 的 `before-step` / `context-overflow` 调用 `compact()`；本
 * 服务不监听 loop 事件，也不 import loop 的事件类型。历史折叠与消息渲染通过
 * 构造函数注入（record 的 `deriveMessageEntries()` 与 loop 的 `toLlmMessage()`），
 * 保证与请求、回放共用同一份投影。
 *
 * @module @new-harness/compaction
 */

import { LlmError } from '@new-harness/llm'
import type { LlmMessage, ToolSchema } from '@new-harness/llm'
import { estimateMessagesTokens, estimateToolSchemaTokens } from '@new-harness/llm-token-meter'
import type { Message, Record, RecordEvent, RecordId, TokenUsage } from '@new-harness/record'
import { Service } from 'cordis'
import type { Context } from 'cordis'
import { resolveCapacity, latestStableSnapshot, stableOverheadOf } from './capacity.ts'
import { effectivePolicy, isSameRoute, normalizeCompactionConfig } from './config.ts'
import { checkpointContent } from './checkpoint.ts'
import {
  eventIdentity,
  hasOpenTurn,
  isCompactionFailureReason,
  lastCheckpoint,
  lastRoute,
  latestHeader,
  spanTools,
} from './events.ts'
import type { CheckpointAnchor } from './selection.ts'
import { safeBoundaries, selectBoundary } from './selection.ts'
import { planPrune } from './prune.ts'
import {
  checkSummaryShrink,
  buildSummaryRequest,
  findSpanEnd,
  resolveSummaryWindow,
  summaryMessagePrice,
  summaryRouteOf,
  summarySendBudget,
} from './summary.ts'
import type {
  CompactNowOptions,
  CompactRequest,
  CompactionConfig,
  CompactionDeps,
  CompactionFailureReason,
  CompactionOutcome,
  MessageEntry,
  ResolvedCompactionPolicy,
} from './types.ts'
import { CompactionError } from './types.ts'

/** 会话持久化服务里本服务用到的唯一方法。 */
interface Flushable {
  /**
   * 等待待写入落盘；失败时重抛。
   * @returns 落盘完成的 promise。
   */
  flush(): Promise<void>
}

/** 一次可见历史的派生视图。 */
interface HistoryView {
  /** 按 seq 递增的事件。 */
  readonly events: readonly RecordEvent[]
  /** 带锚点的可见消息。 */
  readonly entries: readonly MessageEntry[]
  /** 与 `entries` 对齐的文本价。 */
  readonly prices: readonly number[]
  /** 历史总价。 */
  readonly total: number
}

/**
 * 判断两个检查点锚点是否相同。
 * @param left - 当前日志里的锚点。
 * @param right - 摘要开始前的锚点。
 * @returns 都存在且事件 seq 与 endSeq 都相同时为 true。
 */
function sameAnchor(left: CheckpointAnchor | undefined, right: CheckpointAnchor | undefined): boolean {
  if (left === undefined || right === undefined) return left === right
  return left.eventSeq === right.eventSeq && left.endSeq === right.endSeq
}

/** 生成式历史压缩服务。 */
export class Compaction extends Service {
  /** 依赖 record 注册表与 llm 注册表。 */
  static inject = ['records', 'llm']

  private readonly policy: ResolvedCompactionPolicy
  private readonly deps: CompactionDeps
  private readonly locks = new Set<RecordId>()
  /** 摘要失败后本 turn 内不再做自动压力压缩；键是 record，值是 turn 序号。 */
  private readonly suppressed = new Map<RecordId, number>()

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param config - 挂载期配置；挂载即校验形状。
   * @param deps - 历史折叠与消息渲染；由装配层注入。
   */
  constructor(ctx: Context, config: CompactionConfig | undefined, deps: CompactionDeps) {
    super(ctx, 'compaction')
    this.policy = normalizeCompactionConfig(config)
    this.deps = deps
  }

  /**
   * 对一条 record 执行一次压缩。
   *
   * 自动路径（`pressure` / `overflow`）失败时写 `compaction/failed` 并返回
   * `nothing`；手动路径把失败抛给调用方。同一条 record 只允许一次压缩同时
   * 进行，第二次调用直接返回 busy。
   * @param record - 目标 record。
   * @param request - 触发来源、路由、生成参数、事件身份与取消信号。
   * @returns 压缩结果。
   */
  async compact(record: Record, request: CompactRequest): Promise<CompactionOutcome> {
    if (this.locks.has(record.id)) return { outcome: 'busy', reason: 'compacting' }
    this.locks.add(record.id)
    try {
      return await this.execute(record, request)
    } catch (error) {
      if (!(error instanceof CompactionError)) throw error
      const failure = error
      if (failure.code === 'FLUSH_FAILED' || failure.code === 'CONFIG_INVALID'
        || failure.code === 'CAPACITY_TOO_SMALL') throw failure
      if (!isCompactionFailureReason(failure.code)) throw failure
      await this.appendFailure(record, request, failure.code, failure)
      if (request.trigger === 'manual') throw failure
      if (request.trigger === 'pressure' && failure.code.startsWith('SUMMARY_')) {
        this.suppressed.set(record.id, request.turn ?? eventIdentity(record.events()).turn)
      }
      return Object.freeze({ outcome: 'nothing', reason: failure.code })
    } finally {
      this.locks.delete(record.id)
    }
  }

  /**
   * 手动压缩入口：只在 record 空闲时执行。
   *
   * 写前再验失败（摘要等待期间出现新轮/新消息）返回 busy 且不写任何事件；
   * 检查点写入后 `flush()` 失败抛 `FLUSH_FAILED`，不返回 applied。
   * @param record - 目标 record。
   * @param options - 路由与取消信号。
   * @returns 压缩结果。
   */
  async compactNow(record: Record, options: CompactNowOptions = {}): Promise<CompactionOutcome> {
    return await this.compact(record, {
      trigger: 'manual',
      ...(options.route === undefined ? {} : { route: options.route }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
  }

  /** 执行一次压缩；失败以 `CompactionError` 抛出，由 `compact()` 分类。 */
  private async execute(record: Record, request: CompactRequest): Promise<CompactionOutcome> {
    const trigger = request.trigger
    const events = record.events()
    if (trigger === 'manual' && hasOpenTurn(events)) return { outcome: 'busy', reason: 'turn-open' }
    const route = request.route ?? lastRoute(events)
    if (route === undefined) return { outcome: 'nothing', reason: 'no-route' }
    const policy = effectivePolicy(this.policy, route)
    if (trigger !== 'manual' && !policy.auto) return { outcome: 'nothing', reason: 'auto-disabled' }

    const identity = eventIdentity(events)
    const turn = request.turn ?? identity.turn
    const step = request.step ?? identity.step
    // 一个 turn 里摘要失败过就不再对压力触发重试，避免每步付费重试；新 turn 自然解除。
    if (trigger === 'pressure' && this.suppressed.get(record.id) === turn) {
      return { outcome: 'nothing', reason: 'suppressed' }
    }
    const prepared = await this.ctx.llm.prepareCall(route, request.controls, request.signal)
    const stableOverhead = stableOverheadOf(latestStableSnapshot(events))
    const capacity = resolveCapacity({
      policy,
      route,
      ...(prepared.model === undefined ? {} : { model: prepared.model }),
      ...(prepared.maxTokens === undefined ? {} : { maxOutputTokens: prepared.maxTokens }),
      stableOverhead,
      overflow: trigger === 'overflow',
    })
    if (capacity === undefined && trigger === 'pressure') {
      return { outcome: 'nothing', reason: 'no-capacity' }
    }

    let history = this.historyOf(record)
    if (capacity !== undefined) {
      const currentOverhead = this.currentOverhead(history)
      if (trigger === 'pressure' && currentOverhead >= capacity.threshold) {
        return { outcome: 'nothing', reason: 'runtime-gate' }
      }
      // 阈值门只约束自动压力触发；手动入口只要存在可压跨度就执行。
      if (trigger === 'pressure' && history.total + currentOverhead <= capacity.threshold) {
        return { outcome: 'nothing', reason: 'below-threshold' }
      }
    }

    const pruned = await this.prune(record, policy, turn, step)
    if (pruned > 0) history = this.historyOf(record)
    // 修剪已经释放出空间时不再付费摘要；手动入口不看阈值，仍然走到摘要。
    if (trigger !== 'manual' && capacity !== undefined && pruned > 0) {
      const currentOverhead = this.currentOverhead(history)
      if (history.total + currentOverhead <= capacity.threshold) {
        return { outcome: 'nothing', reason: 'pruned-enough', pruned }
      }
    }

    const previousCheckpoint = lastCheckpoint(record.events())
    const plan = selectBoundary({
      entries: history.entries,
      prices: history.prices,
      retain: capacity?.retain ?? 0,
      aggressive: trigger === 'overflow' || capacity === undefined,
      ...(previousCheckpoint === undefined ? {} : { previousCheckpoint }),
    })
    if (plan === undefined) {
      if (trigger === 'manual') {
        return { outcome: 'nothing', reason: 'nothing-to-compact', ...(pruned === 0 ? {} : { pruned }) }
      }
      return { outcome: 'nothing', reason: 'no-safe-boundary', ...(pruned === 0 ? {} : { pruned }) }
    }

    const summaryRoute = summaryRouteOf(policy, route)
    const summaryPrepared = await this.ctx.llm.prepareCall(
      summaryRoute,
      { maxTokens: policy.summary.maxTokens },
      request.signal,
    )
    const sendWindow = resolveSummaryWindow({
      ...(summaryPrepared.model?.contextWindow === undefined
        ? {}
        : { preparedWindow: summaryPrepared.model.contextWindow }),
      ...(policy.summary.contextWindow === undefined
        ? {}
        : { configuredWindow: policy.summary.contextWindow }),
      sameRoute: isSameRoute(policy.summary, route),
      ...(policy.contextWindow === undefined ? {} : { policyContextWindow: policy.contextWindow }),
      ...(policy.historyBudgetTokens === undefined
        ? {}
        : { historyBudgetTokens: policy.historyBudgetTokens }),
    })
    if (sendWindow === undefined) {
      throw new CompactionError(
        'NO_CAPACITY',
        `no summary send window for ${summaryRoute.provider}/${summaryRoute.model}`,
      )
    }

    const summaryPrices = plan.span.map((entry) => summaryMessagePrice(this.deps.renderMessage(entry.message)))
    const lowerBoundSeq = previousCheckpoint?.eventSeq ?? -1
    let endIndex = plan.endIndex
    let tools: readonly ToolSchema[] | undefined
    let toolsPrice = 0
    let sendBudget = 0
    // 缩跨度会改变「跨度里有没有工具调用」，工具声明价与预算随之变化；迭代到稳定。
    for (;;) {
      const spanEntries = history.entries.slice(0, endIndex + 1)
      const hasToolCalls = spanEntries.some(
        (entry) => entry.message.role === 'assistant' && entry.message.toolCalls !== undefined,
      )
      tools = undefined
      toolsPrice = 0
      if (hasToolCalls) {
        const endSeqNow = history.entries[endIndex]!.seq
        const found = spanTools(record.events(), endSeqNow)
        if (found === undefined) {
          throw new CompactionError(
            'SUMMARY_TOOLS_UNKNOWN',
            `compaction span ends at seq ${endSeqNow} but no request/snapshot declares its tools`,
          )
        }
        tools = found.tools
        toolsPrice = estimateToolSchemaTokens(tools)
      }
      sendBudget = summarySendBudget(sendWindow, policy.summary.maxTokens, toolsPrice)
      const next = findSpanEnd({
        entries: history.entries,
        prices: summaryPrices,
        chosenEnd: endIndex,
        budget: sendBudget,
        lowerBoundSeq,
      })
      if (next === undefined) {
        throw new CompactionError(
          'SUMMARY_INPUT_OVER_BUDGET',
          `summary input does not fit budget ${sendBudget} even at the earliest safe boundary`,
        )
      }
      if (next === endIndex) break
      endIndex = next
    }
    const span = history.entries.slice(0, endIndex + 1)
    const endSeq = history.entries[endIndex]!.seq
    const historyBefore = history.prices.slice(0, endIndex + 1).reduce((sum, price) => sum + price, 0)
    const summarySpan: LlmMessage[] = span.map((entry) => this.deps.renderMessage(entry.message))
    const summaryRequest = buildSummaryRequest({
      span: summarySpan,
      ...(tools === undefined ? {} : { tools }),
      maxTokens: policy.summary.maxTokens,
    })

    let usage: TokenUsage | undefined
    let actualProvider = summaryRoute.provider
    let actualModel = summaryRoute.model
    let reply
    try {
      reply = await this.ctx.llm.call(
        {
          route: summaryRoute,
          messages: summaryRequest.messages,
          ...(summaryRequest.tools === undefined ? {} : { tools: summaryRequest.tools }),
          maxTokens: summaryRequest.maxTokens,
        },
        {
          ...(request.signal === undefined ? {} : { signal: request.signal }),
          onAttempt: (report) => {
            // 检查点记录的是这次摘要真实落到的 provider/model（fallback 后可能与配置路由不同）。
            actualProvider = report.provider
            actualModel = report.model
            if (report.usage !== undefined) usage = report.usage
          },
        },
      )
    } catch (error) {
      if (request.signal?.aborted === true
        || (error instanceof LlmError && error.failure?.code === 'ABORTED')) {
        throw new CompactionError('CANCELLED', 'compaction summary call was aborted', { cause: error, usage })
      }
      const detail = error instanceof LlmError
        ? error.failure?.message ?? error.message
        : error instanceof Error ? error.message : String(error)
      throw new CompactionError('SUMMARY_FAILED', `compaction summary call failed: ${detail}`, {
        cause: error,
        detail,
        usage,
      })
    }
    if (reply.usage !== undefined) usage = reply.usage
    const summary = reply.text.trim()
    if (summary === '') {
      throw new CompactionError('SUMMARY_EMPTY', 'compaction summary returned empty text', { usage })
    }
    const content = checkpointContent(summary)
    const shrink = checkSummaryShrink({ checkpointContent: content, spanPrice: historyBefore })
    if (!shrink.smaller) {
      throw new CompactionError(
        'SUMMARY_NOT_SMALLER',
        `checkpoint price ${shrink.afterPrice} is not below span price ${shrink.beforePrice}`,
        { usage },
      )
    }

    if (trigger === 'manual') {
      const currentEvents = record.events()
      if (hasOpenTurn(currentEvents)) return { outcome: 'busy', reason: 'turn-open' }
      if (!sameAnchor(lastCheckpoint(currentEvents), previousCheckpoint)) {
        return { outcome: 'busy', reason: 'changed' }
      }
      const currentEntries = this.deps.deriveEntries(currentEvents)
      const currentEnd = currentEntries.findIndex((entry) => entry.seq === endSeq)
      if (currentEnd < 0 || currentEnd >= currentEntries.length - 1) {
        return { outcome: 'busy', reason: 'changed' }
      }
      if (!safeBoundaries(currentEntries).includes(currentEnd)) {
        return { outcome: 'busy', reason: 'changed' }
      }
    }

    const checkpoint: Message = { role: 'user', content }
    const event = await record.append('compaction/checkpoint', {
      replace: { startSeq: 0, endSeq, message: checkpoint },
      trigger,
      turn,
      step,
      provider: actualProvider,
      model: actualModel,
      ...(usage === undefined ? {} : { usage }),
      historyBeforeTokens: historyBefore,
      historyAfterTokens: shrink.afterPrice,
    })
    if (trigger === 'manual') {
      const persistence = this.ctx.get('sessionPersistence') as Flushable | undefined
      if (persistence !== undefined) {
        try {
          await persistence.flush()
        } catch (error) {
          throw new CompactionError(
            'FLUSH_FAILED',
            'compaction checkpoint was appended but session flush failed',
            { cause: error },
          )
        }
      }
    }
    this.suppressed.delete(record.id)
    return Object.freeze({
      outcome: 'applied',
      checkpointSeq: event.seq,
      pruned,
      historyBeforeTokens: historyBefore,
      historyAfterTokens: shrink.afterPrice,
    })
  }

  /**
   * 派生可见历史并逐条计价。
   * @param record - 目标 record。
   * @returns 事件、条目、价格与总价。
   */
  private historyOf(record: Record): HistoryView {
    const events = record.events()
    const entries = this.deps.deriveEntries(events)
    const prices = entries.map((entry) => estimateMessagesTokens([this.deps.renderMessage(entry.message)]).total)
    let total = 0
    for (const price of prices) total += price
    return { events, entries, prices, total }
  }

  /**
   * 当前固定开销：最近一条 header 的估算总量减去 header 之前的历史价。
   *
   * 含 system、工具声明、注入与 header 当时的图片口径；结果钳到 ≥ 0，兼容
   * 旧口径缺 `toolCalls.arguments` 的日志。
   * @param history - 当前派生历史。
   * @returns 固定开销。
   */
  private currentOverhead(history: HistoryView): number {
    const header = latestHeader(history.events)
    if (header === undefined || header.estimateTotal === undefined) return 0
    let before = 0
    for (let index = 0; index < history.entries.length; index += 1) {
      if (history.entries[index]!.seq < header.seq) before += history.prices[index]!
    }
    return Math.max(0, header.estimateTotal - before)
  }

  /**
   * 修剪全部可见历史里的超阈值 tool 结果。
   * @param record - 目标 record。
   * @param policy - 该路由生效的策略。
   * @param turn - 事件身份。
   * @param step - 事件身份。
   * @returns 写入的修剪条数。
   */
  private async prune(
    record: Record,
    policy: ResolvedCompactionPolicy,
    turn: number,
    step: number,
  ): Promise<number> {
    if (policy.pruneTokens <= 0) return 0
    const entries = this.deps.deriveEntries(record.events())
    let pruned = 0
    for (const entry of entries) {
      const message = entry.message
      if (message.role !== 'tool') continue
      const plan = planPrune(message.content, policy.pruneTokens, policy.pruneHeadRatio)
      if (plan === undefined) continue
      const replacement: Message = { ...message, content: plan.content }
      try {
        await record.append('compaction/prune', {
          replace: { startSeq: entry.seq, endSeq: entry.seq, message: replacement },
          historyBeforeTokens: plan.beforeTokens,
          historyAfterTokens: plan.afterTokens,
          turn,
          step,
        })
      } catch (error) {
        throw new CompactionError(
          'PRUNE_WRITE_FAILED',
          `failed to append compaction/prune for seq ${entry.seq}`,
          { cause: error },
        )
      }
      pruned += 1
    }
    return pruned
  }

  /**
   * 写一条 `compaction/failed`。
   * @param record - 目标 record。
   * @param request - 触发参数。
   * @param reason - 稳定失败原因（事件枚举）。
   * @param failure - 失败详情。
   */
  private async appendFailure(
    record: Record,
    request: CompactRequest,
    reason: CompactionFailureReason,
    failure: CompactionError,
  ): Promise<void> {
    const identity = eventIdentity(record.events())
    await record.append('compaction/failed', {
      trigger: request.trigger,
      turn: request.turn ?? identity.turn,
      step: request.step ?? identity.step,
      reason,
      ...(failure.detail === undefined ? {} : { error: failure.detail }),
      ...(failure.usage === undefined ? {} : { usage: failure.usage }),
    })
  }
}

declare module 'cordis' {
  interface Context {
    /** 生成式历史压缩服务。 */
    compaction: Compaction
  }
}

export default Compaction
