/**
 * loop service（`ctx.agentLoop`）：向 `ctx.agents` 注册一个 driver 工厂，
 * 每个 agent 的一轮输入按绑定模式的组织方式推进：single 单次推理、tool-loop
 * 工具循环，或 sequence 按阶段组合两者；全过程写进绑定好的 record。
 *
 * 这一层只做组织方式本身：不定义子 agent、不做通用重试/压缩/审批；要换组织方式
 * 就换模式，agent / record / llm / context / tools 都不需要改。能力类型、能力
 * 实现与绑定分层见 `@new-harness/mode`。上下文窗口溢出是唯一的例外：loop 发出
 * 恢复事件，监听方返回 `true` 时重试本步一次，救不回则以稳定文本结束。
 *
 * @module @new-harness/loop
 */

import { brandString } from '@new-harness/brand'
import { CAPABILITY_IDS, assertOrganizationCapabilities, normalizeMode } from '@new-harness/mode'
import type { AgentMode } from '@new-harness/mode'
import { Service } from 'cordis'
import type { Context } from 'cordis'
import type {
  Agent,
  AgentDriver,
  AgentDriverHost,
  AgentId,
  AgentOptions,
  CancelCause,
  InboxEntry,
} from '@new-harness/agent'
import type { ImageAttachmentRef } from '@new-harness/attachment'
import type { CallId, MessageBlock, ModeDecisionData, Record as RecordLog, RecordId, TokenUsage } from '@new-harness/record'
import { MODE_DECISION_KEY, repairDanglingToolCalls } from '@new-harness/record'
import { LlmError } from '@new-harness/llm'
import { ActionSplitter } from '@new-harness/action'
import type { ActionPayload } from '@new-harness/action'
import { PresentSplitter } from '@new-harness/present'
import type { PresentPayload } from '@new-harness/present'
import type {
  FinishReason,
  LlmAttemptReport,
  LlmCallControls,
  LlmFailureCode,
  ReasoningBlock,
} from '@new-harness/llm'
import { buildRequest, requestHeader, requestSnapshotEvent } from './request.ts'
import type { LoopBeforeStepEvent, LoopBinding, LoopBudgetState, LoopContextOverflowEvent, ModelSelection } from './types.ts'

export * from './types.ts'
export * from './request.ts'

/**
 * 上下文窗口溢出的稳定失败码。
 *
 * 用户面、`step/end.error`、`assistant/attempt.error` 与 `failure` 分类都用它；
 * host 只透传最终错误的 `message`，不持有第二份文案。
 */
export const CONTEXT_WINDOW_FAILURE_CODE = 'CONTEXT_WINDOW' as const

/**
 * 上下文窗口溢出的稳定用户面文本。
 *
 * 一处定义：实时 `agent/error` 的 message 就是这段文本；历史 attempt 卡的
 * `error` 是 `<CODE>: <TEXT>`，客户端原样显示，不做前缀映射。
 * provider 原文只进 `assistant/attempt.errorDetail` 与日志，不上屏。
 */
export const CONTEXT_WINDOW_FAILURE_TEXT = '模型上下文窗口已满：压缩未能释放足够空间，请新建会话或缩小输入。'

/** 校验过的绑定：模式已解析，`mode` 不再是可选项。 */
type ResolvedBinding = LoopBinding & { readonly mode: AgentMode }

/** 一次请求流的结果：正文、工具调用、推理块、图片引用、present 与终止原因。 */
interface StepRound {
  /** 拼接好的回复正文。 */
  readonly text: string
  /** 模型请求的工具调用，按到达顺序；没有时为空数组。 */
  readonly toolCalls: readonly { readonly callId: string; readonly name: string; readonly arguments: string }[]
  /** provider 在回复流里带回的图片引用（已存成附件）。 */
  readonly images: readonly ImageAttachmentRef[]
  /** provider 在 `done.reasoning` 上带回的完整推理块。 */
  readonly reasoning: readonly ReasoningBlock[]
  /** 正文里拆出来的 present：每段是解析成功或协议失败，交给 present 服务结算。 */
  readonly presents: readonly PresentPayload[]
  /** 正文里拆出来的 action：每段是解析成功或协议失败，交给 action 服务结算。 */
  readonly actions: readonly ActionPayload[]
  /** 流的终止原因。 */
  readonly finishReason: FinishReason
}

/** 一步内请求日志的写入状态；请求构造阶段失败时 `recorded` 保持 false。 */
interface StepLedger {
  /** 本步是否已经写出 `request/header` / `request/snapshot`。 */
  recorded: boolean
}

/**
 * 从抛出的错误里取稳定失败码。
 *
 * 注册表把 provider 失败包成带 `failure` 的 `LlmError`；这里只读那个字段，
 * 不解析错误文本。其它错误没有可分类信息，返回 undefined。
 * @param error - 捕获到的错误。
 * @returns 失败码；没有可分类信息时为 undefined。
 */
function failureCodeOf(error: unknown): LlmFailureCode | undefined {
  return error instanceof LlmError ? error.failure?.code : undefined
}

/**
 * 判断错误是否来自取消：AbortError，或消息里带 abort。
 * @param error - 捕获到的错误。
 * @returns 是取消时为 true。
 */
function isAbort(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'AbortError' || failureCodeOf(error) === 'ABORTED'
}

/**
 * 把捕获的错误压成与 `step/end.error` 同形的单行文本。
 *
 * 上下文窗口溢出是唯一的特例：用户面只拿稳定文本，provider 原文已经在
 * `assistant/attempt.errorDetail` 里，不混进这条文本。
 * @param error - 捕获到的错误。
 * @returns 有稳定码时是 `<CODE>: <message>`，否则是原始说明。
 */
function failureTextOf(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error)
  const code = failureCodeOf(error)
  if (code === CONTEXT_WINDOW_FAILURE_CODE) {
    return `${CONTEXT_WINDOW_FAILURE_CODE}: ${CONTEXT_WINDOW_FAILURE_TEXT}`
  }
  return code === undefined ? detail : `${code}: ${detail}`
}

/** 非空字符串（去掉首尾空白后仍非空）。 */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * 读取绑定里的会话级模型选择。
 *
 * 返回的是**原对象引用**，不是副本：组装层原地更新同一个对象，loop 每一步重读
 * 才能让切换从下一次请求生效。形状不对时报错，错误在下一轮以 `agent/error`
 * 出现，而不是静默退回固定 `route`。
 * @param value - 绑定里的 `selection`。
 * @returns 模型选择；未给时为 undefined。
 */
function readSelection(value: unknown): ModelSelection | undefined {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('agent loop binding.selection must be an object with { provider, model }')
  }
  const { provider, model, reasoningEffort } = value as {
    provider?: unknown
    model?: unknown
    reasoningEffort?: unknown
  }
  if (!isNonEmptyString(provider) || !isNonEmptyString(model)) {
    throw new Error('agent loop binding.selection must contain non-empty provider and model strings')
  }
  if (reasoningEffort !== undefined && !isNonEmptyString(reasoningEffort)) {
    throw new Error('agent loop binding.selection.reasoningEffort must be a non-empty string')
  }
  return value as ModelSelection
}

/**
 * 校验绑定里的显式生成参数，返回规范化后的副本。
 *
 * 规则与 `ctx.llm.prepareCall()` 的入参校验一致，这里提前拦住是为了让错误在
 * `agent/error` 里指向绑定字段，而不是走一次模型调用才发现。
 * @param controls - 绑定里的 `controls` 原始值。
 * @returns 只含已声明字段的冻结对象；未给时为 undefined。
 */
function readControls(controls: unknown): LlmCallControls | undefined {
  if (controls === undefined) return undefined
  if (controls === null || typeof controls !== 'object' || Array.isArray(controls)) {
    throw new Error('agent loop binding.controls must be an object')
  }
  const { reasoningEffort, maxTokens, temperature, stop } = controls as {
    reasoningEffort?: unknown
    maxTokens?: unknown
    temperature?: unknown
    stop?: unknown
  }
  if (reasoningEffort !== undefined && !isNonEmptyString(reasoningEffort)) {
    throw new Error('agent loop binding.controls.reasoningEffort must be a non-empty string')
  }
  if (
    maxTokens !== undefined
    && (typeof maxTokens !== 'number' || !Number.isInteger(maxTokens) || maxTokens <= 0)
  ) {
    throw new Error('agent loop binding.controls.maxTokens must be a positive integer')
  }
  if (
    temperature !== undefined
    && (typeof temperature !== 'number'
      || !Number.isFinite(temperature)
      || temperature < 0
      || temperature > 2)
  ) {
    throw new Error('agent loop binding.controls.temperature must be a number within [0,2]')
  }
  if (
    stop !== undefined
    && (!Array.isArray(stop) || stop.length === 0 || stop.some((entry) => !isNonEmptyString(entry)))
  ) {
    throw new Error('agent loop binding.controls.stop must be a non-empty array of non-empty strings')
  }
  return Object.freeze({
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(stop === undefined ? {} : { stop: Object.freeze([...(stop as readonly string[])]) }),
  })
}

/**
 * 校验 loop 运行期的预算状态。
 *
 * 对象由组装层持有并原地更新：这里只校验形状并**原样返回同一个引用**，让 limits
 * 的运行时更新与 used 的累加在后续轮次里可见。
 * @param value - `binding.budget`。
 * @returns 校验后的预算状态；未提供时为 undefined。
 */
function readBudget(value: unknown): LoopBudgetState | undefined {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('agent loop binding.budget must be an object with limits and used')
  }
  const record = value as {
    limits?: unknown
    used?: unknown
  }
  if (record.limits !== undefined) {
    const raw = record.limits
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('agent loop binding.budget.limits must be an object')
    }
    const readLimit = (key: string, required: boolean): number | undefined => {
      const limit = (raw as Record<string, unknown>)[key]
      if (limit === undefined) {
        if (required) throw new Error(`agent loop binding.budget.limits.${key} is required`)
        return undefined
      }
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0) {
        throw new Error(`agent loop binding.budget.limits.${key} must be a positive integer`)
      }
      return limit
    }
    readLimit('maxInputTokens', false)
    readLimit('maxOutputTokens', false)
    readLimit('maxTotalTokens', true)
  }
  const used = record.used
  if (used === null || typeof used !== 'object' || Array.isArray(used)) {
    throw new Error('agent loop binding.budget.used must be { inputTokens, outputTokens }')
  }
  const counters = used as { inputTokens?: unknown; outputTokens?: unknown }
  if (
    typeof counters.inputTokens !== 'number'
    || !Number.isFinite(counters.inputTokens)
    || counters.inputTokens < 0
    || typeof counters.outputTokens !== 'number'
    || !Number.isFinite(counters.outputTokens)
    || counters.outputTokens < 0
  ) {
    throw new Error('agent loop binding.budget.used.inputTokens/outputTokens must be non-negative numbers')
  }
  // 原样返回同一个对象：limits 的运行时更新与 used 的累加必须在后续轮次可见。
  return value as LoopBudgetState
}

/**
 * 检查预算是否已经超限。
 *
 * 严格大于才算超限：累计恰好等于上限仍然放行（边界语义写进 README）。返回的文本
 * 形如 `budget exceeded: total 1200/1000`；多个分项同时超限时按 input/output/total
 * 顺序用 `, ` 连接。
 * @param state - 预算状态。
 * @returns 可读的超限说明；未设上限或未超限时为 undefined。
 */
function budgetFailure(state: LoopBudgetState): string | undefined {
  const limits = state.limits
  if (limits === undefined) return undefined
  const usedTotal = state.used.inputTokens + state.used.outputTokens
  const exceeded: string[] = []
  if (limits.maxInputTokens !== undefined && state.used.inputTokens > limits.maxInputTokens) {
    exceeded.push(`input ${state.used.inputTokens}/${limits.maxInputTokens}`)
  }
  if (limits.maxOutputTokens !== undefined && state.used.outputTokens > limits.maxOutputTokens) {
    exceeded.push(`output ${state.used.outputTokens}/${limits.maxOutputTokens}`)
  }
  if (usedTotal > limits.maxTotalTokens) {
    exceeded.push(`total ${usedTotal}/${limits.maxTotalTokens}`)
  }
  return exceeded.length === 0 ? undefined : `budget exceeded: ${exceeded.join(', ')}`
}

/**
 * 把一次真实 provider 调用的 usage 累加进预算状态；没有 usage 时什么都不做（不猜）。
 * @param state - 预算状态。
 * @param usage - 这次尝试的用量；可能缺失。
 */
function addBudgetUsage(state: LoopBudgetState | undefined, usage: { inputTokens: number; outputTokens: number } | undefined): void {
  if (state === undefined || usage === undefined) return
  state.used.inputTokens += usage.inputTokens
  state.used.outputTokens += usage.outputTokens
}

/**
 * 校验并读出绑定里的模式。
 *
 * 模式是绑定的必填字段：缺了直接失败，不替调用方选内置模式。装配层
 * （`@new-harness/base`）与子 agent provider 都显式传解析出的模式；这里重新
 * 规范化并做组织方式的能力检查，因此程序化构造的绑定同样失败关闭。
 * @param value - 绑定里的 `mode` 原始值。
 * @returns 规范化后的模式。
 */
function readMode(value: unknown): AgentMode {
  if (value === undefined) {
    throw new Error('agent loop binding.mode is required; resolve a mode and pass it to the driver')
  }
  const mode = normalizeMode(value, { source: 'agent loop binding.mode' })
  assertOrganizationCapabilities(mode)
  return mode
}

/**
 * 检查模式声明为必需的能力在运行时确实可用。
 *
 * 只检查 loop 能观察到的能力类型（模型、工具、附件、审批、沙箱）；记忆、技能与
 * MCP 没有运行时 service，声明由装配层核对。缺能力时失败关闭，不让模式带着
 * 缺口跑。装配层在启动时也调用这一个实现做同样的检查，运行中的状态变化由
 * loop 每轮再查。
 * @param ctx - 装配 loop 的 context。
 * @param mode - 已规范化的模式。
 */
export function assertModeCapabilities(ctx: Context, mode: AgentMode): void {
  for (const capability of CAPABILITY_IDS) {
    const requirement = mode.capabilities[capability]
    if (requirement?.required !== true) continue
    let available: boolean
    switch (capability) {
      case 'model':
        available = ctx.get('llm') !== undefined
        break
      case 'tools':
        available = ctx.get('tools') !== undefined
        break
      case 'attachments':
        available = ctx.get('attachments') !== undefined
        break
      case 'approval':
        available = ctx.get('approval') !== undefined
        break
      case 'sandbox':
        available = ctx.get('sandbox') !== undefined
        break
      default:
        // memory / skills / mcp 没有可查询的运行时 service；装配层按行/选项核对。
        continue
    }
    if (!available) {
      throw new Error(
        `agent mode "${mode.id}" requires the "${capability}" capability, but this harness does not provide it`,
      )
    }
  }
}

/**
 * 校验并读出一个 agent 的绑定。
 *
 * 负载由调用方原样给到 agent，因此这里要挡的不只是「字段错」，还有
 * 「整块不是对象」。错误消息直接写清缺什么，便于在 `agent/error` 里定位。
 * @param payload - `ctx.agents.create()` 收到的 driver 负载。
 * @returns 校验通过的绑定。
 */
function readBinding(payload: unknown): ResolvedBinding {
  if (payload === null || typeof payload !== 'object') {
    throw new Error('agent loop driver payload must be an object with { record, route }')
  }
  const { record, route, maxParallelToolCalls, toolFilter, systemPrompt, controls, imageBytesBudget, imageTokenBudget, selection, budget, mode } = payload as {
    record?: unknown
    route?: unknown
    maxParallelToolCalls?: unknown
    toolFilter?: unknown
    systemPrompt?: unknown
    controls?: unknown
    imageBytesBudget?: unknown
    imageTokenBudget?: unknown
    selection?: unknown
    budget?: unknown
    mode?: unknown
  }
  if (typeof record !== 'string' || record.trim() === '') {
    throw new Error('agent loop binding.record must be a non-empty record id')
  }
  if (route === null || typeof route !== 'object') {
    throw new Error('agent loop binding.route must be an object with { provider, model }')
  }
  const { provider, model } = route as { provider?: unknown; model?: unknown }
  if (
    typeof provider !== 'string'
    || provider.trim() === ''
    || typeof model !== 'string'
    || model.trim() === ''
  ) {
    throw new Error('agent loop binding.route must contain non-empty provider and model strings')
  }
  if (
    maxParallelToolCalls !== undefined
    && (!Number.isInteger(maxParallelToolCalls) || (maxParallelToolCalls as number) <= 0)
  ) {
    throw new Error('agent loop binding.maxParallelToolCalls must be a positive integer')
  }
  if (toolFilter !== undefined && typeof toolFilter !== 'function') {
    throw new Error('agent loop binding.toolFilter must be a function')
  }
  if (systemPrompt !== undefined && typeof systemPrompt !== 'string') {
    throw new Error('agent loop binding.systemPrompt must be a string')
  }
  if (
    imageBytesBudget !== undefined
    && (!Number.isInteger(imageBytesBudget) || (imageBytesBudget as number) <= 0)
  ) {
    throw new Error('agent loop binding.imageBytesBudget must be a positive integer')
  }
  if (
    imageTokenBudget !== undefined
    && (!Number.isInteger(imageTokenBudget) || (imageTokenBudget as number) <= 0)
  ) {
    throw new Error('agent loop binding.imageTokenBudget must be a positive integer')
  }
  const parsedControls = readControls(controls)
  const parsedSelection = readSelection(selection)
  const parsedBudget = readBudget(budget)
  return {
    record: record as RecordId,
    route: { provider, model },
    mode: readMode(mode),
    ...(parsedSelection === undefined ? {} : { selection: parsedSelection }),
    ...(parsedControls === undefined ? {} : { controls: parsedControls }),
    ...(parsedBudget === undefined ? {} : { budget: parsedBudget }),
    ...(maxParallelToolCalls === undefined
      ? {}
      : { maxParallelToolCalls: maxParallelToolCalls as number }),
    ...(toolFilter === undefined
      ? {}
      : { toolFilter: toolFilter as LoopBinding['toolFilter'] }),
    ...(systemPrompt === undefined ? {} : { systemPrompt: systemPrompt as string }),
    ...(imageBytesBudget === undefined ? {} : { imageBytesBudget: imageBytesBudget as number }),
    ...(imageTokenBudget === undefined ? {} : { imageTokenBudget: imageTokenBudget as number }),
  }
}

/**
 * 检查点刷新失败。
 *
 * 单独的类型让轮次收尾能区分「检查点拒绝」与普通模型/工具失败：前者即使已经
 * 写了 request/header 也还没有模型尝试，需要补一条失败的 step/end。
 */
class CheckpointFailure extends Error {
  /** 失败发生在哪个屏障。 */
  readonly barrier: 'step' | 'request' | 'tool'

  /**
   * @param barrier - 失败屏障。
   * @param message - 错误文本。
   */
  constructor(barrier: 'step' | 'request' | 'tool', message: string) {
    super(message)
    this.name = 'CheckpointFailure'
    this.barrier = barrier
  }
}

/** 单个 agent 的一轮驱动：串行地取输入、按模式推进、写 record。 */
class LoopDriver implements AgentDriver {
  readonly #ctx: Context
  readonly #drivers: Map<AgentId, LoopDriver>
  #payload: unknown
  #agentId: AgentId | undefined
  #closed = false
  /** 当前尚未结算的模型调用；没有调用在进行时为 undefined。 */
  #inflight: AbortController | undefined
  /** 当前轮的 record；没有进行中的轮时为 undefined。 */
  #turnRecord: RecordLog | undefined
  /** 当前轮已开始的 step 数。 */
  #turnSteps = 0
  /**
   * 轮次边界上的串行链：steer 与 `turn/end` 排同一条链。
   *
   * 提交是异步的，await 期间轮次可能已经收尾；把「轮是否还开着」的判断放进链里，
   * steer 的消息才不会落在 `turn/end` 之后。
   */
  #turnTail: Promise<unknown> = Promise.resolve()
  /** 当前轮在 record 里的序号（`turn/start` 条数，从 1 开始）；`loop/before-step` 带上它。 */
  #turnNumber = 0
  /** 本步已记录的真实 provider 调用数；溢出重试后继续递增 attempt 号。 */
  #attemptsRecorded = 0
  /** 当前轮是否已经写过 `turn/end`。 */
  #turnClosed = true
  /**
   * 本轮是否收到过取消请求。
   *
   * `cancel()` 只 abort 模型流；工具执行期间（等审批、跑长命令）流早就结束了，
   * abort 没有作用点。这个标记让工具返回后能立刻收尾，而不是继续下一步。
   */
  #cancelRequested = false

  /**
   * @param ctx - 装配 loop 的 context，用来查找 record 与 llm。
   * @param payload - 每个 agent 各自的 driver 负载，按 `LoopBinding` 解释。
   * @param drivers - service 级注册表，供 steering 按 agent id 找到本驱动。
   */
  constructor(ctx: Context, payload: unknown, drivers: Map<AgentId, LoopDriver>) {
    this.#ctx = ctx
    this.#payload = payload
    this.#drivers = drivers
  }

  /**
   * 启动驱动循环；循环里的每一步失败都上报给 agent，不会让循环本身退出。
   * @param agent - 只读的 agent 视图，组装上下文时用作身份。
   * @param host - 取输入、上报失败与空闲的唯一通道。
   */
  start(agent: Agent, host: AgentDriverHost): void {
    this.#agentId = agent.id
    this.#drivers.set(agent.id, this)
    // 循环自身意外抛出（不该发生）时也要落到 agent 的失败通道，而不是悬挂。
    void this.#run(agent, host).catch((error: unknown) => {
      host.fail(error)
      host.idle()
    })
  }

  /**
   * 把一条用户消息注入当前轮的下一步请求。
   *
   * steering 不新开一轮：只把 `user/message` 追加到当前轮的 record 里，下一次
   * step 组装历史时自然带上它。没有进行中的轮（含刚落完 `turn/end`）时返回
   * false，调用方据此报错；不会让消息落进一个不会再被读取的日志位置。
   * @param content - 非空文本。
   * @param source - 来源标签；缺省 `steer`。
   * @returns 是否已注入当前轮。
   */
  async steer(content: string, source = 'steer'): Promise<boolean> {
    const run = this.#turnTail.then(async () => {
      // 轮次是否仍开着必须在链内重检：await 期间 `turn/end` 可能已经提交。
      const record = this.#turnRecord
      if (record === undefined || this.#turnClosed) return false
      if (typeof content !== 'string' || content.trim() === '') {
        throw new Error('steer message must be non-empty text')
      }
      await record.appendUserMessage({ content, source })
      return true
    })
    this.#turnTail = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * 中止当前进行中的模型调用；状态迁移由 agent 自己处理，这里不额外改动。
   * @param _cause - 停止原因（本驱动不需要）。
   * @param _keepInbox - 是否保留已入队输入（本驱动不需要）。
   */
  cancel(_cause: CancelCause, _keepInbox: boolean): void {
    this.#cancelRequested = true
    this.#inflight?.abort()
  }

  /** 退出循环并中止进行中的请求；`take()` 的 rejection 也会让循环自然结束。 */
  dispose(): void {
    this.#closed = true
    if (this.#agentId !== undefined && this.#drivers.get(this.#agentId) === this) {
      this.#drivers.delete(this.#agentId)
    }
    this.#inflight?.abort()
  }

  /** 串行取输入，一轮一轮地推进，直到被销毁。 */
  async #run(agent: Agent, host: AgentDriverHost): Promise<void> {
    while (!this.#closed) {
      let entry: InboxEntry
      try {
        entry = await host.take()
      } catch {
        // 销毁时 take() 以 AGENT_DISPOSED reject，这就是循环的退出条件之一。
        return
      }
      if (this.#closed) return
      try {
        const binding = readBinding(this.#payload)
        assertModeCapabilities(this.#ctx, binding.mode)
        const record = this.#resolveRecord(binding.record)
        await this.#turn(agent, host, record, binding, entry)
        host.idle()
      } catch (error) {
        // 绑定不合法、record 未注册、模型失败或 abort：先把当前轮收尾，再上报。
        const turnRecord = this.#turnRecord
        if (turnRecord !== undefined) {
          try {
            await this.#finishTurn(turnRecord, isAbort(error) ? 'cancelled' : 'failed')
          } catch (finishError) {
            // 收尾自己也写不进去：两个失败都要如实，原始错误不能被磁盘错误盖掉。
            host.fail(new AggregateError(
              [error, finishError],
              'the turn failed and its turn/end could not be committed',
            ))
            host.idle()
            continue
          }
        }
        host.fail(error)
        host.idle()
      }
    }
  }

  /**
   * 一个检查点屏障：等已写入的 record 事件落盘。
   *
   * 没有挂持久化服务时是 no-op（无持久化就没有可丢的工作）。flush 失败时抛
   * {@link CheckpointFailure}；调用方因此不会构造请求、不会执行工具。
   *
   * 失败不再写 `checkpoint/failed` 事件：提交点已经在 `append()` 上，失败当场
   * 抛出，现场就是调用栈；为它写一条事件是在为一个不可能落盘的失败留痕。
   * @param barrier - 屏障位置。
   */
  private async checkpoint(barrier: 'step' | 'request' | 'tool'): Promise<void> {
    const persistence = this.#ctx.get('sessionPersistence') as { flush(): Promise<void> } | undefined
    if (persistence === undefined) return
    try {
      await persistence.flush()
    } catch (error) {
      const detail = failureTextOf(error)
      throw new CheckpointFailure(barrier, `checkpoint flush failed before ${barrier}: ${detail}`)
    }
  }

  /** 按 id 找到绑定的 record；不存在时抛错。 */
  #resolveRecord(id: RecordId): RecordLog {
    const record = this.#ctx.records.get(id)
    if (record === undefined) {
      throw new Error(`agent loop record "${id}" is not registered in ctx.records`)
    }
    return record
  }

  /**
   * 写 `turn/end` 并清掉当前轮状态；一轮只写一次。
   * @param record - 当前轮的 record。
   * @param outcome - 完成、失败或取消。
   */
  async #finishTurn(record: RecordLog, outcome: 'completed' | 'failed' | 'cancelled'): Promise<void> {
    const run = this.#turnTail.then(async () => {
      if (this.#turnClosed) return
      await record.append('turn/end', { steps: this.#turnSteps, outcome })
      // 标志在提交之后才置位：提交失败时这一轮仍然是开着的，steer 不会把一个
      // 没有 turn/end 的轮次当成已收尾。
      this.#turnClosed = true
      this.#turnRecord = undefined
    })
    this.#turnTail = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * 执行一轮：写用户消息，然后按模式的组织方式推进，直到这一轮结束。
   *
   * 组织方式只有三种：`single` 恰好一次推理、不声明工具面；`tool-loop` 反复
   * 推理/执行工具直到模型不再请求工具；`sequence` 按阶段顺序组合前两者。所有
   * 阶段共用同一份 record，steering 注入的下一 step 请求同样对所有组织方式生效。
   * 没有 step 上限：这一轮一直推进，直到模型停止请求工具、被取消或失败。
   * @param agent - 只读的 agent 视图，作为上下文身份。
   * @param host - 取注入内容与上报状态。
   * @param record - 绑定的 record。
   * @param binding - 模型路由、显式生成参数、模式与并发策略。
   * @param entry - 本轮的用户输入。
   */
  async #turn(
    agent: Agent,
    host: AgentDriverHost,
    record: RecordLog,
    binding: ResolvedBinding,
    entry: InboxEntry,
  ): Promise<void> {
    this.#turnSteps = 0
    this.#turnClosed = false
    this.#turnRecord = record
    this.#cancelRequested = false
    // 上一轮若在工具执行期间中断，record 里会留下悬空调用；开始新轮前先补明确
    // 结果：有 tool/call 的记 TOOL_OUTCOME_UNKNOWN（可能已执行），没有的记
    // TOOL_NOT_STARTED（从未开始、可安全重试）。恢复路径（open）会做同一件事，
    // 这里覆盖「同进程失败后继续」的情况。
    await repairDanglingToolCalls(record)
    await record.append('turn/start', {
      input: entry.content,
      ...(entry.source === undefined ? {} : { source: entry.source }),
    })
    // 这一轮怎么接的：判定随输入一起到达，写在轮开始之后、用户消息之前。
    // 没有判定的轮（排队执行、steering、子代理）不写这条事件。
    const decision = decisionOf(entry.metadata)
    if (decision !== undefined) await record.append('mode/decided', decision)
    // 轮序号从 record 数：resume 后同一个 record 里已有更早的 turn，驱动实例自己
    // 的计数器不能当轮序号用。
    this.#turnNumber = 0
    for (const event of record.events()) {
      if (event.type === 'turn/start') this.#turnNumber += 1
    }
    // 纯文本也走同一条异步写入：写入口只有一个，图片的 inline→ref 归一留在
    // record 层，loop 不重复判断；带块时一并写入，字节仍只由上层提供引用。
    await record.appendUserMessage({
      content: entry.content,
      ...(entry.blocks === undefined ? {} : { blocks: entry.blocks }),
      ...(entry.source === undefined ? {} : { source: entry.source }),
    })
    /** 领下一个 step 号；只给号，计数等 `step/start` 真正提交之后才推进。 */
    const nextStep = (): number => this.#turnSteps + 1
    /** 单次推理：一次请求，不声明工具面，模型请求工具即失败关闭。 */
    const runSingle = async (): Promise<void> => {
      await this.#step(agent, host, record, binding, nextStep(), false)
    }
    /** 工具循环：模型不再请求工具时结束本阶段。 */
    const runToolLoop = async (): Promise<void> => {
      for (;;) {
        const done = await this.#step(agent, host, record, binding, nextStep(), true)
        if (done) return
      }
    }
    const organization = binding.mode.organization
    if (organization.kind === 'single') {
      await runSingle()
    } else if (organization.kind === 'tool-loop') {
      await runToolLoop()
    } else {
      for (const phase of organization.phases) {
        if (phase.organization.kind === 'single') await runSingle()
        else await runToolLoop()
      }
    }
    await this.#finishTurn(record, 'completed')
  }

  /**
   * 执行一个 step：广播请求前事件、组装材料、调模型、执行工具（若允许），把全部
   * 过程写进 record。
   *
   * 执行顺序：预算门 → `loop/before-step`（等所有监听方完成；压缩在这里把替换
   * 事件写进 record）→ `checkpoint('step')` → `buildRequest()`（派生历史 →
   * context 组装 → `prepareCall()` 合并生成参数 → 拼 system）→ 写
   * `request/header` / `request/snapshot` → 调模型 → 没有 tool calls 就收尾；有则
   * 把 assistant 的 tool calls 写进 record、执行工具、把结果写回去，再进入下一步。
   *
   * 上下文窗口溢出时给监听方一次恢复机会（`loop/context-overflow`）：监听方返回
   * `true` 就重新组装请求重试一次（注入与取消信号完全复用第一次的值）；救不回
   * 则以稳定文本失败，provider 原文只留在 `assistant/attempt.errorDetail`。
   *
   * `single` 组织用 `allowTools === false` 调到本方法：请求里不声明工具面，模型
   * 仍然请求工具时这一轮失败关闭（不执行、也不写无法配对的历史）。
   *
   * @param agent - 只读的 agent 视图，作为上下文身份。
   * @param host - 取注入内容与上报状态。
   * @param record - 绑定的 record。
   * @param binding - 模型路由、模式与显式生成参数。
   * @param step - 本步在当轮里的序号，从 1 开始。
   * @param allowTools - 本步是否声明并执行工具。
   * @returns true 表示模型没有请求工具，本阶段结束。
   */
  async #step(
    agent: Agent,
    host: AgentDriverHost,
    record: RecordLog,
    binding: ResolvedBinding,
    step: number,
    allowTools: boolean,
  ): Promise<boolean> {
    await record.append('step/start', { index: step })
    // 已提交的 step 数：`turn/end` 记的是文件里真实存在的 step，写不进去的不算。
    this.#turnSteps = step
    // 会话级选择在每次请求前重读：切换从下一次请求生效；正在流式执行的那一步
    // 已经用启动时的选择构造好请求，不受影响。
    const selection = binding.selection
    const route = {
      provider: selection?.provider ?? binding.route.provider,
      model: selection?.model ?? binding.route.model,
    }
    // 会话级推理力度只覆盖这一层；maxTokens/temperature/stop 仍走绑定与
    // provider 默认值的原有合并。
    const controls = selection?.reasoningEffort === undefined
      ? binding.controls
      : { ...binding.controls, reasoningEffort: selection.reasoningEffort }
    const stepBinding: ResolvedBinding = {
      ...binding,
      route,
      ...(controls === undefined ? {} : { controls }),
    }
    // 注入每步只取一次：溢出重试复用同一份，不再次 takeInjected()（第二次会是空的）。
    const injected = host.takeInjected().map((injection) => injection.content)
    // 信号在建请求前就挂上：`prepareCall()` 的能力查询与随后的模型流共用它；
    // 溢出重试沿用同一个 controller，取消语义不因重试改变。
    const controller = new AbortController()
    this.#inflight = controller
    // 本步是否已经写出请求日志；请求构造阶段失败时没有，回放据此把该步记成
    // 「未发出请求」，而不是缺了请求证据的坏日志。
    const ledger: StepLedger = { recorded: false }
    /** 本步请求过的工具调用数；失败终态要如实带上这个数。 */
    let requestedToolCalls = 0
    // 本步只做一次溢出重试；重试标记按 step 局部持有，下一步自然清空。
    let overflowRetried = false
    // 本步已记录的真实尝试数：跨溢出重试连续编号（第二次 streamResolved 的
    // `report.attempt` 会从 1 重新数，日志里的 attempt 必须递增）。
    this.#attemptsRecorded = 0
    const stepEvent: LoopBeforeStepEvent = {
      record,
      step,
      turn: this.#turnNumber,
      route,
      ...(controls === undefined ? {} : { controls }),
      signal: controller.signal,
    }
    try {
      // 预算门（步骤入口）：resume 后已经超限、或上一步已用满时，这里直接失败，
      // 不构造请求、不调模型、不执行工具；step/end 失败终态由下面的 catch 补。
      const budgetAtStepStart = binding.budget === undefined ? undefined : budgetFailure(binding.budget)
      if (budgetAtStepStart !== undefined) throw new Error(budgetAtStepStart)
      // 预算门之后、屏障 3 之前广播：监听方（压缩）在请求组装前把替换事件写进
      // record，loop 等所有监听方完成，派生历史才包含它们刚写的日志。没有监听方
      // 时这一步是 no-op。
      await this.#ctx.parallel('loop/before-step', stepEvent)
      // 屏障 3：下一步请求开始前，先把上一步的响应/结果与当前 step 记录落盘。
      await this.checkpoint('step')
      let round: StepRound
      for (;;) {
        try {
          round = await this.#requestRound(agent, record, stepBinding, step, injected, allowTools, controller, ledger)
        } catch (error) {
          if (failureCodeOf(error) !== CONTEXT_WINDOW_FAILURE_CODE) throw error
          // provider 原文只用于恢复与日志；用户面拿稳定文本。
          const failure = error instanceof LlmError ? error.failure : undefined
          const providerMessage = failure?.message ?? (error instanceof Error ? error.message : String(error))
          if (!overflowRetried) {
            overflowRetried = true
            const overflow: LoopContextOverflowEvent = {
              ...stepEvent,
              failure: { code: CONTEXT_WINDOW_FAILURE_CODE, message: providerMessage },
            }
            // 返回 true 表示监听方已经释放空间（例如写了检查点）：重建请求再发一次。
            if (await this.#ctx.serial('loop/context-overflow', overflow) === true) continue
          }
          // 救不回：本步只写一次失败终态，最终错误文本固定，provider 原文不再冒出。
          await record.append('step/end', {
            index: step,
            toolCalls: 0,
            outcome: 'failed',
            error: `${CONTEXT_WINDOW_FAILURE_CODE}: ${CONTEXT_WINDOW_FAILURE_TEXT}`,
          })
          throw new LlmError('LLM_PROVIDER_FAILED', CONTEXT_WINDOW_FAILURE_TEXT, {
            code: CONTEXT_WINDOW_FAILURE_CODE,
            message: providerMessage,
          })
        }
        break
      }
      // 预算：usage 已在 onAttempt 里按真实调用累加，这里只判断是否超限。超限时
      // 本轮以预算错误失败：不写 assistant/message、不执行工具、不发下一步请求；
      // 失败原因落在 step/end 上，turn/end 仍记 failed。
      if (binding.budget !== undefined) {
        const exceeded = budgetFailure(binding.budget)
        if (exceeded !== undefined) {
          await record.append('step/end', { index: step, toolCalls: 0, outcome: 'failed', error: exceeded })
          throw new Error(exceeded)
        }
      }
      const reply = {
        text: round.text,
        toolCalls: round.toolCalls,
        finishReason: round.finishReason,
      }
      // assistant 的 blocks 顺序固定：推理块在前、文本其次、图片最后。推理块带
      // signature 时原样保留，下一轮请求由适配器决定是否回放。三者都没有且文本
      // 为空时不写 blocks，纯文本回复保持旧形状。
      const assistantBlocks: MessageBlock[] | undefined =
        round.reasoning.length === 0 && round.images.length === 0
          ? undefined
          : [
            ...round.reasoning.map((block) => ({
              type: 'reasoning' as const,
              text: block.text,
              ...(block.signature === undefined ? {} : { signature: block.signature }),
            })),
            ...(reply.text === '' ? [] : [{ type: 'text' as const, text: reply.text }]),
            ...round.images.map((attachment) => ({ type: 'image' as const, attachment })),
          ]
      // 截断守卫：finishReason='length' 说明输出在工具调用中途被截断，收到的
      // tool calls 不是完整调用。此时不执行工具、不写带 toolCalls 的 assistant；
      // 已经产出的推理/文本/图片仍写回历史，然后以失败收尾让 turn/end 记 failed。
      if (reply.finishReason === 'length' && reply.toolCalls.length > 0) {
        const error = 'model output truncated (finishReason=length) before tool calls completed'
        if (assistantBlocks !== undefined || reply.text !== '') {
          await record.append('assistant/message', {
            content: reply.text,
            ...(assistantBlocks === undefined ? {} : { blocks: assistantBlocks }),
          })
        }
        await this.#settlePresents(record, round.presents)
        await this.#settleActions(record, round.actions)
        await record.append('step/end', { index: step, toolCalls: 0, outcome: 'failed', error })
        throw new Error(error)
      }
      if (reply.toolCalls.length === 0) {
        await record.append('assistant/message', {
          content: reply.text,
          ...(assistantBlocks === undefined ? {} : { blocks: assistantBlocks }),
        })
        await this.#settlePresents(record, round.presents)
        await this.#settleActions(record, round.actions)
        await record.append('step/end', { index: step, toolCalls: 0 })
        return true
      }
      // 单次推理不声明工具面：模型仍然请求工具时失败关闭，不执行工具，也不写
      // 一条没有配对结果的 assistant/message（否则下一轮历史非法）。这次失败的
      // 是这一步的组织方式，不是 provider 调用——attempt 已由 onAttempt 记过。
      if (!allowTools) {
        const error = `agent mode "${binding.mode.id}" organization single does not allow tool calls`
        await record.append('step/end', { index: step, toolCalls: 0, outcome: 'failed', error })
        throw new Error(error)
      }
      const toolCalls = reply.toolCalls.map((call) => ({
        callId: brandString<CallId>(call.callId),
        name: call.name,
        arguments: call.arguments,
      }))
      requestedToolCalls = toolCalls.length
      await record.append('assistant/message', {
        content: reply.text,
        toolCalls,
        ...(assistantBlocks === undefined ? {} : { blocks: assistantBlocks }),
      })
      await this.#settlePresents(record, round.presents)
      await this.#settleActions(record, round.actions)
      // 屏障 2：带 tool calls 的 assistant 已记录；每个调用真正开始前由 onStart
      // 同步写 tool/call 并 flush，因此 assistant/message 与第一条 tool/call 会
      // 在同一次 flush 里一起落盘，工具正文之前的落盘保证仍然成立。
      const execution = await this.#ctx.tools.execute(reply.toolCalls, {
        signal: controller.signal,
        maxParallelToolCalls: binding.maxParallelToolCalls,
        scope: agent.scope,
        agent,
        onStart: async (call) => {
          await record.append('tool/call', {
            callId: brandString<CallId>(call.callId),
            name: call.name,
          })
          await this.checkpoint('tool')
        },
      }).catch(async (error: unknown) => {
        // 工具屏障失败是 fail-closed：工具没有执行，也不写合成结果。已有
        // tool/call 的调用由下一轮开始前（或恢复时）的 repairDanglingToolCalls
        // 补成 TOOL_OUTCOME_UNKNOWN，没有 tool/call 的补成 TOOL_NOT_STARTED，
        // 因此派生历史仍能配对。
        if (error instanceof CheckpointFailure) throw error
        // 其它批执行失败（取消/内部异常）：record 里已经有一条带 tool calls 的
        // assistant，必须为每个调用补一条 isError 结果，否则下一轮请求会拿到
        // 「assistant 要调工具、后面却没有结果」的非法历史。
        const detail = error instanceof Error ? error.message : String(error)
        // 取消不是工具失败：给模型一句能读懂的结果，别把运行时的 aborted 文案
        // 当成工具报错写进历史。
        const content = isAbort(error)
          ? 'tool execution cancelled: the turn was stopped before a result was available'
          : `tool execution failed: ${detail}`
        for (const call of reply.toolCalls) {
          await record.append('tool/result', {
            callId: brandString<CallId>(call.callId),
            content,
            isError: true,
          })
        }
        throw error
      })
      for (const result of execution.results) {
        // 工具可以返回图片：blocks 里只有已存在的引用，原样写进日志。
        await record.append('tool/result', {
          callId: brandString<CallId>(result.callId),
          content: result.content,
          ...(result.isError ? { isError: true } : {}),
          ...(result.blocks === undefined ? {} : { blocks: result.blocks }),
        })
      }
      // 工具执行期间收到的取消：结果照写（历史要配对），本步以 cancelled 收尾，
      // 轮次由 #run 写 turn/end。不这样收，工具里等审批的轮次会一直挂到超时，
      // 客户端断开后也没人收尾。
      if (this.#cancelRequested) {
        const error = new Error('agent cancelled while a tool call was in flight')
        error.name = 'AbortError'
        await record.append('step/end', {
          index: step,
          toolCalls: reply.toolCalls.length,
          outcome: 'cancelled',
          error: error.message,
        })
        throw error
      }
      await record.append('step/end', { index: step, toolCalls: reply.toolCalls.length })
      return false
    } catch (error) {
      // 请求构造阶段的失败没有真实 provider 调用，因此没有 attempt：补一条
      // step/end 失败终态再上抛。模型调用自身的失败已由 onAttempt 记过，不在
      // 这里重复；检查点失败是例外，request/header 可能已写但没有模型尝试，
      // 也要补 step/end（屏障 2 时 assistant/message 已写，同样需要失败终态）。
      if (!ledger.recorded || error instanceof CheckpointFailure) {
        await record.append('step/end', {
          index: step,
          toolCalls: 0,
          outcome: isAbort(error) ? 'cancelled' : 'failed',
          error: failureTextOf(error),
        })
      } else if (isAbort(error)) {
        // 工具批被取消：请求已经发出、assistant 与部分结果已经写进 record，
        // 这一步必须有失败终态，否则记录停在 tool/call 上，谁都不知道它结束了。
        await record.append('step/end', {
          index: step,
          toolCalls: requestedToolCalls,
          outcome: 'cancelled',
          error: failureTextOf(error),
        })
      }
      throw error
    } finally {
      if (this.#inflight === controller) this.#inflight = undefined
    }
  }

  /**
   * 结算一步里拆出来的 present。
   *
   * 每段交给 present 服务：接受写 `present/action`，拒绝写 `present/failed`。
   * 没有挂 present 服务时正文里不会出现协议，也就没有可结算的段；真出现说明
   * 解析与挂载对不上，直接报错，不静默丢弃。
   * @param record - 本步写入的 record。
   * @param presents - 拆出来的 present 段，按到达顺序。
   */
  async #settlePresents(record: RecordLog, presents: readonly PresentPayload[]): Promise<void> {
    if (presents.length === 0) return
    const present = this.#ctx.get('present')
    if (present === undefined) {
      throw new Error('present blocks were parsed but ctx.present is not mounted')
    }
    for (const payload of presents) await present.accept(record, payload)
  }

  /**
   * 结算一步里拆出来的 action。
   *
   * 每段交给 action 服务：动作存在、属于模型可发起、不需要用户确认、参数满足
   * schema 时执行并写 `action/result`，否则写 `action/failed`。执行是异步的（要
   * 走能力运行时），loop 等它落完再写 `step/end`，下一步请求因此能看到完整记录。
   * 没有挂 action 服务时正文里不会出现协议，也就没有可结算的段；真出现说明解析
   * 与挂载对不上，直接报错，不静默丢弃。
   * @param record - 本步写入的 record。
   * @param actions - 拆出来的 action 段，按到达顺序。
   */
  async #settleActions(record: RecordLog, actions: readonly ActionPayload[]): Promise<void> {
    if (actions.length === 0) return
    const action = this.#ctx.get('action')
    if (action === undefined) {
      throw new Error('action blocks were parsed but ctx.action is not mounted')
    }
    for (const payload of actions) await action.accept(record, payload)
  }

  /**
   * 发一次真实请求：组装、写请求日志、落盘、流式消费到终止事件。
   *
   * 溢出重试会再次调用它：每次都重新组装请求（压缩可能刚改写了历史），写入新的
   * `request/header` / `request/snapshot`，成功或失败都按真实调用记 attempt。
   * @param agent - 只读的 agent 视图，作为上下文身份。
   * @param record - 绑定的 record。
   * @param binding - 本步生效的路由、生成参数与模式。
   * @param step - 本步在当轮里的序号，从 1 开始。
   * @param injected - 本步注入的文本；重试复用同一份。
   * @param allowTools - 本步是否声明工具面。
   * @param controller - 本步的取消控制器；重试沿用同一个。
   * @param ledger - 请求日志写入状态；写出 header 后置为已记录。
   * @returns 这次请求流的正文、工具调用、推理块、图片与终止原因。
   */
  async #requestRound(
    agent: Agent,
    record: RecordLog,
    binding: ResolvedBinding,
    step: number,
    injected: readonly string[],
    allowTools: boolean,
    controller: AbortController,
    ledger: StepLedger,
  ): Promise<StepRound> {
    const built = await buildRequest({
      ctx: this.#ctx,
      agentId: agent.id,
      record,
      binding,
      injected,
      scope: agent.scope,
      signal: controller.signal,
      allowTools,
    })
    const { request } = built
    // header 与快照从同一份请求压出来：header 记 prepareCall() 的准备值与本步
    // 输入估算（估算只落日志，不改请求），快照记非派生输入；快照 hash 与上一条
    // 相同则只写 hash。
    await record.append(
      'request/header',
      requestHeader(request, step, built.imageTokens, built.imageBudget, built.contextWindow),
    )
    await record.append('request/snapshot', requestSnapshotEvent(record, built, step))
    ledger.recorded = true
    // 屏障 1：请求日志已写；必须在模型适配器构造/开始流之前落盘。
    await this.checkpoint('request')
    const parts: string[] = []
    // present 与 action 只在对应的通道挂着时解析：目录与协议由同一个服务挂进系统
    // 提示词，没有它就没有协议文本，正文里也不该出现对应的块。两个拆分器串起来用，
    // 谁的块都不进可见正文，块外的字一个不丢。
    const presentSplitter = this.#ctx.get('present') === undefined ? undefined : new PresentSplitter()
    const actionSplitter = this.#ctx.get('action') === undefined ? undefined : new ActionSplitter()
    const requested: Array<{ callId: string; name: string; arguments: string }> = []
    // provider 在回复流里带回的图片：先存成附件引用，随 assistant/message 的
    // blocks 写进日志；字节不进 record。
    const images: ImageAttachmentRef[] = []
    // provider 在 done.reasoning 上带回的完整推理块：按到达顺序存进 assistant
    // 历史，下一轮请求从历史回放。
    const reasoning: ReasoningBlock[] = []
    let finishReason: FinishReason | undefined
    // 每次真实 provider 调用都写一条 attempt：成功、失败、取消都记，编号与
    // 真实路由取报告；预算也在这里按真实调用累加，失败尝试同样花了 token。
    // 计时来自注册表可注入的时钟，原样写进记录；没有事件的尝试只有 durationMs。
    // attempt 号按本步已记录的真实调用数递增，跨溢出重试连续。
    const onAttempt = async (report: LlmAttemptReport): Promise<void> => {
      addBudgetUsage(binding.budget, report.usage)
      this.#attemptsRecorded += 1
      const errorFields = report.error === undefined
        ? {}
        : report.error.code === CONTEXT_WINDOW_FAILURE_CODE
          // 上下文窗口溢出的用户面只留稳定文本；provider 原文进 log-only 字段。
          ? {
            error: `${CONTEXT_WINDOW_FAILURE_CODE}: ${CONTEXT_WINDOW_FAILURE_TEXT}`,
            errorDetail: report.error.message,
          }
          : { error: `${report.error.code}: ${report.error.message}` }
      await record.append('assistant/attempt', {
        step,
        attempt: this.#attemptsRecorded,
        provider: report.provider,
        model: report.model,
        outcome: report.outcome,
        ...errorFields,
        ...(report.usage === undefined ? {} : { usage: report.usage }),
        ...(report.firstTokenMs === undefined ? {} : { firstTokenMs: report.firstTokenMs }),
        ...(report.durationMs === undefined ? {} : { durationMs: report.durationMs }),
      })
    }
    for await (const event of this.#ctx.llm.streamResolved(request, { signal: controller.signal, onAttempt })) {
      if (event.type === 'text-delta') {
        // present / action 块从可见正文里剥掉：屏幕上不出现协议，块外的字一个不丢。
        let visible = event.text
        if (presentSplitter !== undefined) visible = presentSplitter.push(visible)
        if (actionSplitter !== undefined) visible = actionSplitter.push(visible)
        if (visible !== '') {
          parts.push(visible)
          this.#ctx.emit('loop/delta', agent, visible)
        }
      } else if (event.type === 'tool-call') {
        requested.push({ callId: event.callId, name: event.name, arguments: event.arguments })
      } else if (event.type === 'image') {
        const attachments = this.#ctx.get('attachments')
        if (attachments === undefined) {
          throw new Error(
            'assistant message contains an image but no attachment service is mounted (ctx.attachments); '
              + 'mount an attachment provider such as @new-harness/attachment-local',
          )
        }
        images.push(await attachments.put({ mediaType: event.mediaType, data: event.data }))
      } else if (event.type === 'done') {
        finishReason = event.finishReason
        if (event.reasoning !== undefined) reasoning.push(...event.reasoning)
      } else {
        // 终止事件是 error 或 aborted：attempt 已由 onAttempt 记过（一次真实
        // 调用只记一条），这里只用带 failure 的 LlmError 交给外层收尾。
        throw new LlmError(
          'LLM_PROVIDER_FAILED',
          `llm provider "${binding.route.provider}" ended with ${event.type}: ${event.message}`,
          { code: event.code, message: event.message },
        )
      }
    }
    // 注册表保证流以终止事件结束，因此走到这里一定有 done；保留兜底只为类型收窄。
    if (finishReason === undefined) throw new Error('llm stream ended without a done event')
    // 流结束时把还压在缓冲里的正文交出去；没闭合的 present / action 块在这里记成
    // 协议失败。present 先 flush，再把它交出的尾巴喂给 action 拆分器。
    let tail = presentSplitter?.flush() ?? ''
    if (actionSplitter !== undefined) tail = actionSplitter.push(tail) + actionSplitter.flush()
    if (tail !== '') {
      parts.push(tail)
      this.#ctx.emit('loop/delta', agent, tail)
    }
    return {
      text: parts.join(''),
      toolCalls: requested,
      images,
      reasoning,
      presents: presentSplitter?.take() ?? [],
      actions: actionSplitter?.take() ?? [],
      finishReason,
    }
  }
}

/**
 * 从入队元数据里读本轮判定。
 *
 * 形状是调用方的契约：字段缺失或类型不对直接抛错，不补一条假判定，也不把
 * 判不出来的那一轮写成「没判定」。
 * @param metadata - 入队条目的不透明元数据。
 * @returns 判定事实；没有 {@link MODE_DECISION_KEY} 时为 undefined。
 */
function decisionOf(metadata: Readonly<Record<string, unknown>> | undefined): ModeDecisionData | undefined {
  const raw = metadata?.[MODE_DECISION_KEY]
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${MODE_DECISION_KEY} metadata must be an object`)
  }
  const value = raw as Record<string, unknown>
  /**
   * 取一个必填的字符串字段。
   * @param key - 字段名。
   * @returns 该字段。
   */
  const required = (key: string): string => {
    const field = value[key]
    if (typeof field !== 'string' || field === '') {
      throw new Error(`${MODE_DECISION_KEY}.${key} must be a non-empty string`)
    }
    return field
  }
  /**
   * 取一个可选的字符串字段。
   * @param key - 字段名。
   * @returns 该字段；没写时为 undefined。
   */
  const optional = (key: string): string | undefined => value[key] === undefined ? undefined : required(key)
  const mode = optional('mode')
  const error = optional('error')
  if (mode === undefined && error === undefined) {
    throw new Error(`${MODE_DECISION_KEY} needs either a mode or an error`)
  }
  const provider = optional('provider')
  const model = optional('model')
  if ((provider === undefined) !== (model === undefined)) {
    throw new Error(`${MODE_DECISION_KEY} carries provider and model together`)
  }
  const ms = value.ms
  if (ms !== undefined && (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 0)) {
    throw new Error(`${MODE_DECISION_KEY}.ms must be a non-negative integer when present`)
  }
  const reason = optional('reason')
  const usage = usageOf(value.usage)
  const active = required('active')
  const switchedFrom = optional('switchedFrom')
  if (switchedFrom !== undefined && switchedFrom === active) {
    throw new Error(`${MODE_DECISION_KEY}.switchedFrom must differ from the mode that is running`)
  }
  return {
    ...(mode === undefined ? {} : { mode }),
    active,
    ...(switchedFrom === undefined ? {} : { switchedFrom }),
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
    ...(reason === undefined ? {} : { reason }),
    ...(ms === undefined ? {} : { ms }),
    ...(usage === undefined ? {} : { usage }),
    ...(error === undefined ? {} : { error }),
  }
}

/**
 * 读判定那次调用的 token 用量。
 * @param raw - 元数据里的 `usage` 字段。
 * @returns 用量；没写时为 undefined。
 */
function usageOf(raw: unknown): TokenUsage | undefined {
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${MODE_DECISION_KEY}.usage must be an object`)
  }
  const value = raw as Record<string, unknown>
  /**
   * 取一个非负整数计数字段。
   * @param key - 字段名。
   * @returns 该计数。
   */
  const tokens = (key: string): number => {
    const field = value[key]
    if (typeof field !== 'number' || !Number.isInteger(field) || field < 0) {
      throw new Error(`${MODE_DECISION_KEY}.usage.${key} must be a non-negative integer`)
    }
    return field
  }
  return { inputTokens: tokens('inputTokens'), outputTokens: tokens('outputTokens') }
}

/**
 * agent 驱动器装配点（`ctx.agentLoop`）：把 loop 的 driver 工厂注册到 `ctx.agents`。
 *
 * 挂载顺序有要求：先 agent、record、llm，再 loop——构造时要访问 `ctx.agents`。
 * driver 注册随本 service 的 fiber 释放，卸载 loop 之后 `create()` 会退回
 * `AGENT_NO_DRIVER`。
 */
export class AgentLoop extends Service {
  // cordis 只允许插件访问自己声明依赖的 service；声明之后挂载顺序也由它保证。
  static inject = ['agents', 'records', 'llm', 'context', 'tools']

  /** 每个 agent 的驱动实例；steering 按 agent id 找到当前轮。 */
  private readonly drivers = new Map<AgentId, LoopDriver>()

  /**
   * 在本 context 上提供 `agentLoop` service，并注册 driver 工厂。
   * @param ctx - 拥有该 service 的 context；须先挂载 agent、record 与 llm。
   */
  constructor(ctx: Context) {
    super(ctx, 'agentLoop')
    this.ctx.effect(() => {
      const unregister = this.ctx.agents.registerDriver(
        (options: AgentOptions) => new LoopDriver(this.ctx, options.driver, this.drivers),
      )
      return () => unregister()
    }, 'agentLoop.registerDriver()')
  }

  /**
   * 把一条用户消息注入 agent 当前轮的下一步请求。
   *
   * 只对正在跑的轮有效：没有进行中的轮时返回 false（调用方报错），不会为它
   * 新开一轮，也不会把消息写进一个不会再被读到的位置。消息以 `user/message`
   * 落 record、来源标成 `steer`，下一次 step 的历史因此能看到它。
   * @param agent - 目标 agent。
   * @param content - 非空文本。
   * @returns 是否已注入当前轮。
   */
  async steer(agent: Agent, content: string): Promise<boolean> {
    const driver = this.drivers.get(agent.id)
    if (driver === undefined) {
      throw new Error(`agent "${agent.id}" is not driven by the loop; steering is unavailable`)
    }
    return await driver.steer(content)
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `AgentLoop` service 提供的 agent 驱动器装配点。 */
    agentLoop: AgentLoop
  }

  interface Events {
    /** 模型流式产出的一段正文；UI 可增量显示。 */
    'loop/delta'(agent: Agent, text: string): void
  }
}

export default AgentLoop
