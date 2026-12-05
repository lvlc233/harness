/**
 * loop service（`ctx.agentLoop`）：向 `ctx.agents` 注册一个 driver 工厂，
 * 每个 agent 的一轮输入按 ReAct step 循环推进：组装材料、调模型、执行工具，
 * 直到模型不再请求工具；全过程写进绑定好的 record。
 *
 * 这一层只做一条主路径：不定义子 agent、不做重试/压缩/审批；要换组织方式
 * 就换一个 driver 工厂，agent / record / llm / context / tools 都不需要改。
 *
 * @module @new-harness/loop
 */

import { brandString } from '@new-harness/brand'
import { Service } from 'cordis'
import type { Context } from 'cordis'
import { scopeOf } from '@new-harness/scope'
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
import type { CallId, Record as RecordLog, RecordId } from '@new-harness/record'
import { repairDanglingToolCalls } from '@new-harness/record'
import { LlmError } from '@new-harness/llm'
import type { FinishReason, LlmCallControls, LlmFailureCode, LlmUsage } from '@new-harness/llm'
import { buildRequest, requestHeader, requestSnapshotEvent } from './request.ts'
import type { LoopBinding, LoopBudgetState, LoopNode, ModelSelection } from './types.ts'

export * from './types.ts'
export * from './request.ts'

/** 一轮里允许的最大 step 数；防止工具调用死循环。 */
const DEFAULT_MAX_STEPS = 8

/** 没有声明骨架时的默认节点：一段 react。 */
const DEFAULT_SKELETON: readonly LoopNode[] = Object.freeze([{ id: 'step1', kind: 'react' }])

/**
 * 从 agent 的 scope 链与绑定额外父 key 生成工具 scope keys。
 * @param agent - 当前 agent。
 * @param binding - loop 绑定，可带额外父 key。
 * @returns 从远到近的 key；没有 scope 时退回 agent id。
 */
function scopeKeysOf(agent: Agent, binding: LoopBinding): readonly string[] {
  const keys: string[] = []
  for (const key of binding.scopeParents ?? []) {
    if (!keys.includes(key)) keys.push(key)
  }
  let scope = scopeOf(agent.ctx)
  while (scope !== undefined) {
    if (!keys.includes(scope.key)) keys.push(scope.key)
    scope = scope.parent
  }
  return keys.length === 0 ? [String(agent.id)] : keys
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
  return error instanceof Error
    && (error.name === 'AbortError' || /abort/i.test(error.message))
}

/**
 * 把捕获的错误压成与 `assistant/attempt.error` 同形的单行文本。
 * @param error - 捕获到的错误。
 * @returns 有稳定码时是 `<CODE>: <message>`，否则是原始说明。
 */
function failureTextOf(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error)
  const code = failureCodeOf(error)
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
 * 校验一个节点里与类型无关的公共字段。
 * @param node - 原始节点 payload。
 * @param where - 错误消息里的位置。
 * @returns 可直接展开进节点对象的公共字段。
 */
function readNodeCommon(node: Record<string, unknown>, where: string): {
  id: string
  next?: string
  provider?: string
  model?: string
  tools?: { allow?: readonly string[]; deny?: readonly string[] }
  maxSteps?: number
} {
  if (typeof node.id !== 'string' || node.id.trim() === '') {
    throw new Error(`${where}.id must be a non-empty string`)
  }
  if (node.next !== undefined && (typeof node.next !== 'string' || node.next.trim() === '')) {
    throw new Error(`${where}.next must be a non-empty node id`)
  }
  if (node.provider !== undefined && (typeof node.provider !== 'string' || node.provider.trim() === '')) {
    throw new Error(`${where}.provider must be a non-empty string`)
  }
  if (node.model !== undefined && (typeof node.model !== 'string' || node.model.trim() === '')) {
    throw new Error(`${where}.model must be a non-empty string`)
  }
  if (node.maxSteps !== undefined && (!Number.isInteger(node.maxSteps) || (node.maxSteps as number) < 1)) {
    throw new Error(`${where}.maxSteps must be a positive integer`)
  }
  let tools: { allow?: readonly string[]; deny?: readonly string[] } | undefined
  if (node.tools !== undefined) {
    if (node.tools === null || typeof node.tools !== 'object' || Array.isArray(node.tools)) {
      throw new Error(`${where}.tools must be a mapping`)
    }
    const raw = node.tools as Record<string, unknown>
    const unknown = Object.keys(raw).filter((key) => key !== 'allow' && key !== 'deny')
    if (unknown.length > 0) throw new Error(`${where}.tools has unknown field "${unknown[0]}"`)
    const readList = (value: unknown, field: string): readonly string[] => {
      if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
        throw new Error(`${where}.tools.${field} must be an array of non-empty strings`)
      }
      return Object.freeze(value as string[])
    }
    const allow = raw.allow === undefined ? undefined : readList(raw.allow, 'allow')
    const deny = raw.deny === undefined ? undefined : readList(raw.deny, 'deny')
    if (allow === undefined && deny === undefined) throw new Error(`${where}.tools must set allow or deny`)
    tools = Object.freeze({
      ...(allow === undefined ? {} : { allow }),
      ...(deny === undefined ? {} : { deny }),
    })
  }
  return {
    id: node.id,
    ...(node.next === undefined ? {} : { next: node.next as string }),
    ...(node.provider === undefined ? {} : { provider: node.provider as string }),
    ...(node.model === undefined ? {} : { model: node.model as string }),
    ...(tools === undefined ? {} : { tools }),
    ...(node.maxSteps === undefined ? {} : { maxSteps: node.maxSteps as number }),
  }
}

/**
 * 解析绑定里的构成模式骨架。
 *
 * 缺省返回 undefined，调用方回落到 {@link DEFAULT_SKELETON}。这里只校验形状：
 * id 唯一、`think`/`gate` 必须带非空 prompt、`gate` 必须有非空 routes。图结构
 * （跳转目标、环、可达性）由模式文件解析器负责，这里不重复实现。
 * @param value - 绑定里的 `skeleton`。
 * @returns 冻结的节点序列；未给时为 undefined。
 */
function readSkeleton(value: unknown): readonly LoopNode[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('agent loop binding.skeleton must be a non-empty array')
  }
  const ids = new Set<string>()
  return Object.freeze(value.map((item, index) => {
    const where = `agent loop binding.skeleton[${index}]`
    if (item === null || typeof item !== 'object') {
      throw new Error(`${where} must be an object`)
    }
    const node = item as Record<string, unknown>
    if (typeof node.id !== 'string' || node.id.trim() === '') {
      throw new Error(`${where}.id must be a non-empty string`)
    }
    if (ids.has(node.id)) throw new Error(`${where}.id "${node.id}" is duplicated`)
    ids.add(node.id)
    if (node.kind === 'stop') {
      const extra = ['next', 'provider', 'model', 'tools', 'maxSteps'].filter((key) => node[key] !== undefined)
      if (extra.length > 0) throw new Error(`${where}.stop cannot set "${extra[0]}"`)
      return Object.freeze({ id: node.id, kind: 'stop' as const })
    }
    const common = readNodeCommon(node, where)
    if (node.kind === 'react') return Object.freeze({ ...common, kind: 'react' as const })
    if (node.kind === 'think') {
      if (typeof node.prompt !== 'string' || node.prompt.trim() === '') {
        throw new Error(`${where}.prompt must be a non-empty string`)
      }
      return Object.freeze({ ...common, kind: 'think' as const, prompt: node.prompt.trim() })
    }
    if (node.kind === 'gate') {
      if (typeof node.prompt !== 'string' || node.prompt.trim() === '') {
        throw new Error(`${where}.prompt must be a non-empty string`)
      }
      const routes = node.routes
      if (routes === null || typeof routes !== 'object' || Array.isArray(routes) || Object.keys(routes).length === 0) {
        throw new Error(`${where}.routes must be a non-empty mapping`)
      }
      const parsed: Record<string, string> = {}
      for (const [decision, target] of Object.entries(routes)) {
        if (typeof target !== 'string' || target.trim() === '') {
          throw new Error(`${where}.routes.${decision} must be a node id`)
        }
        parsed[decision] = target
      }
      return Object.freeze({
        ...common,
        kind: 'gate' as const,
        prompt: node.prompt.trim(),
        routes: Object.freeze(parsed),
      })
    }
    throw new Error(`${where}.kind must be "think", "react", "gate" or "stop"`)
  }))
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
 * 把一次模型调用的 usage 累加进预算状态；没有 usage 时什么都不做（不猜）。
 * @param state - 预算状态。
 * @param usage - provider 返回的用量；可能缺失。
 */
function addBudgetUsage(state: LoopBudgetState | undefined, usage: { inputTokens: number; outputTokens: number } | undefined): void {
  if (state === undefined || usage === undefined) return
  state.used.inputTokens += usage.inputTokens
  state.used.outputTokens += usage.outputTokens
}

/**
 * 校验并读出一个 agent 的绑定。
 *
 * 负载由调用方原样给到 agent，因此这里要挡的不只是「字段错」，还有
 * 「整块不是对象」。错误消息直接写清缺什么，便于在 `agent/error` 里定位。
 * @param payload - `ctx.agents.create()` 收到的 driver 负载。
 * @returns 校验通过的绑定。
 */
function readBinding(payload: unknown): LoopBinding {
  if (payload === null || typeof payload !== 'object') {
    throw new Error('agent loop driver payload must be an object with { record, route }')
  }
  const { record, route, maxSteps, maxParallelToolCalls, compact, toolFilter, scopeParents, systemPrompt, controls, imageBytesBudget, imageTokenBudget, skeleton, selection, budget } = payload as {
    record?: unknown
    route?: unknown
    maxSteps?: unknown
    maxParallelToolCalls?: unknown
    compact?: unknown
    toolFilter?: unknown
    scopeParents?: unknown
    systemPrompt?: unknown
    controls?: unknown
    imageBytesBudget?: unknown
    imageTokenBudget?: unknown
    skeleton?: unknown
    selection?: unknown
    budget?: unknown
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
  if (maxSteps !== undefined && (!Number.isInteger(maxSteps) || (maxSteps as number) <= 0)) {
    throw new Error('agent loop binding.maxSteps must be a positive integer')
  }
  if (
    maxParallelToolCalls !== undefined
    && (!Number.isInteger(maxParallelToolCalls) || (maxParallelToolCalls as number) <= 0)
  ) {
    throw new Error('agent loop binding.maxParallelToolCalls must be a positive integer')
  }
  if (compact !== undefined && typeof compact !== 'function') {
    throw new Error('agent loop binding.compact must be a function')
  }
  if (toolFilter !== undefined && typeof toolFilter !== 'function') {
    throw new Error('agent loop binding.toolFilter must be a function')
  }
  if (scopeParents !== undefined && (!Array.isArray(scopeParents) || scopeParents.some((key) => typeof key !== 'string'))) {
    throw new Error('agent loop binding.scopeParents must be a string array')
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
  const parsedSkeleton = readSkeleton(skeleton)
  const parsedSelection = readSelection(selection)
  const parsedBudget = readBudget(budget)
  return {
    record: record as RecordId,
    route: { provider, model },
    ...(parsedSelection === undefined ? {} : { selection: parsedSelection }),
    ...(parsedControls === undefined ? {} : { controls: parsedControls }),
    ...(parsedSkeleton === undefined ? {} : { skeleton: parsedSkeleton }),
    ...(parsedBudget === undefined ? {} : { budget: parsedBudget }),
    ...(maxSteps === undefined ? {} : { maxSteps: maxSteps as number }),
    ...(maxParallelToolCalls === undefined
      ? {}
      : { maxParallelToolCalls: maxParallelToolCalls as number }),
    ...(compact === undefined
      ? {}
      : { compact: compact as LoopBinding['compact'] }),
    ...(toolFilter === undefined
      ? {}
      : { toolFilter: toolFilter as LoopBinding['toolFilter'] }),
    ...(scopeParents === undefined ? {} : { scopeParents: scopeParents as readonly string[] }),
    ...(systemPrompt === undefined ? {} : { systemPrompt: systemPrompt as string }),
    ...(imageBytesBudget === undefined ? {} : { imageBytesBudget: imageBytesBudget as number }),
    ...(imageTokenBudget === undefined ? {} : { imageTokenBudget: imageTokenBudget as number }),
  }
}

/**
 * 节点级工具 allow/deny 判定。
 *
 * `deny` 优先；只写了 `allow` 时其它工具全部隐藏；两者都没写时全部可见。
 * @param tools - 节点声明的工具策略。
 * @param name - 工具名。
 * @returns 该工具在节点里是否可见。
 */
function nodeToolsMatch(
  tools: { readonly allow?: readonly string[]; readonly deny?: readonly string[] } | undefined,
  name: string,
): boolean {
  if (tools === undefined) return true
  if (tools.deny?.includes(name) === true) return false
  if (tools.allow !== undefined) return tools.allow.includes(name)
  return true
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

/** 单个 agent 的一轮驱动：串行地取输入、调模型、写 record。 */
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
  /** 当前轮是否已经写过 `turn/end`。 */
  #turnClosed = true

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
    const record = this.#turnRecord
    if (record === undefined || this.#turnClosed) return false
    if (typeof content !== 'string' || content.trim() === '') {
      throw new Error('steer message must be non-empty text')
    }
    await record.appendUserMessage({ content, source })
    return true
  }

  /**
   * 中止当前进行中的模型调用；状态迁移由 agent 自己处理，这里不额外改动。
   * @param _cause - 停止原因（本驱动不需要）。
   * @param _keepInbox - 是否保留已入队输入（本驱动不需要）。
   */
  cancel(_cause: CancelCause, _keepInbox: boolean): void {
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
        const record = this.#resolveRecord(binding.record)
        await this.#turn(agent, host, record, binding, entry)
        host.idle()
      } catch (error) {
        // 绑定不合法、record 未注册、模型失败或 abort：先把当前轮收尾，再上报。
        if (this.#turnRecord !== undefined) {
          this.#finishTurn(this.#turnRecord, isAbort(error) ? 'cancelled' : 'failed')
        }
        host.fail(error)
        host.idle()
      }
    }
  }

  /**
   * 一个检查点屏障：等已写入的 record 事件落盘。
   *
   * 没有挂持久化服务时是 no-op（无持久化就没有可丢的工作）。flush 失败时：
   * 先写一条 `checkpoint/failed` 供恢复现场与测试断言，再抛
   * {@link CheckpointFailure}；调用方因此不会构造请求、不会执行工具。
   * @param record - 当前轮的 record。
   * @param barrier - 屏障位置。
   */
  private async checkpoint(record: RecordLog, barrier: 'step' | 'request' | 'tool'): Promise<void> {
    const persistence = this.#ctx.get('sessionPersistence') as { flush(): Promise<void> } | undefined
    if (persistence === undefined) return
    try {
      await persistence.flush()
    } catch (error) {
      const detail = failureTextOf(error)
      record.append('checkpoint/failed', { barrier, error: detail })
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
  #finishTurn(record: RecordLog, outcome: 'completed' | 'failed' | 'cancelled'): void {
    if (this.#turnClosed) return
    this.#turnClosed = true
    this.#turnRecord = undefined
    record.append('turn/end', { steps: this.#turnSteps, outcome })
  }

  /**
   * 一步结束后下一个节点的下标。
   *
   * `gate` 按模型输出大小写不敏感地命中 `routes`；没命中时走兜底 `next`，两个
   * 都没有就返回 undefined（这一步以失败收场）。`think`/`react` 优先走显式
   * `next`，否则走数组里的下一个。跳转目标不存在时同样返回 undefined。
   * @param node - 刚结束的节点。
   * @param current - 该节点在骨架里的下标。
   * @param indexOf - 节点 id 到下标。
   * @param reply - 模型这一步的文本输出。
   * @returns 下一个节点下标；无法继续时为 undefined。
   */
  #nextNode(
    node: LoopNode,
    current: number,
    indexOf: ReadonlyMap<string, number>,
    reply: string,
  ): number | undefined {
    if (node.kind === 'gate') {
      const decision = reply.trim().toLowerCase()
      for (const [key, target] of Object.entries(node.routes)) {
        if (key.toLowerCase() === decision) return indexOf.get(target)
      }
      return node.next === undefined ? undefined : indexOf.get(node.next)
    }
    if (node.kind === 'stop') return undefined
    if (node.next === undefined) return current + 1
    return indexOf.get(node.next)
  }

  /**
   * 执行一轮：写用户消息，然后按绑定的节点序列推进。
   *
   * 节点来自构成模式骨架（`binding.skeleton`），缺省只有一段 `react`，与旧行为
   * 一致。`think` 只走一个不提供工具的模型调用；`gate` 同样是单次调用，但会按
   * 输出在小写不敏感命中 `routes` 后跳到目标节点；`react` 按 ReAct 循环推进，
   * 直到模型不再请求工具；`stop` 直接结束本轮。所有节点的 step 共用 `maxSteps`
   * 预算，跳转只能向前。
   *
   * 每一步：`buildRequest()` 一步交出请求（派生历史 → 压缩 → context 组装 →
   * `prepareCall()` 合并生成参数 → 拼 system）→ 从请求压出 `request/header` →
   * 从同一份请求压出 `request/snapshot`（内容未变时只写 hash）→
   * 调模型 → 没有 tool calls 就按节点类型决定下一个节点；有则把 assistant 的
   * tool calls 写进 record、执行工具、把结果写回去，再进入下一步。
   *
   * `request/header` 每步都写（现有行为），记录的是 `prepareCall()` 的准备值
   * （适配器可能在 wire 上补 provider 缺省值或丢不兼容参数）；
   * `request/snapshot` 与它同位置、只记 record 派生不出来的输入（system、注入、
   * 压缩器**改写后**的历史、工具声明、context、图片保留张数），重放时用
   * `replayRequests()` 就能把每一步的请求重建出来。
   * 会话恢复时 binding 来自当前配置面，因此以当前配置为准重新解析，而不是
   * 沿用旧 header（对应 DSH 的 waterfall 替换语义：新快照替换旧 header）。
   * 绑定带 `selection` 时每一步开始前重读它：会话级切换从下一次请求生效，
   * 节点级 `provider`/`model` 仍然优先；已经发出的请求保持它启动时的选择。
   * @param agent - 只读的 agent 视图，作为上下文身份。
   * @param host - 取注入内容与上报状态。
   * @param record - 绑定的 record。
   * @param binding - 模型路由、显式生成参数、节点序列与步数/并发策略。
   * @param entry - 本轮的用户输入。
   */
  async #turn(
    agent: Agent,
    host: AgentDriverHost,
    record: RecordLog,
    binding: LoopBinding,
    entry: InboxEntry,
  ): Promise<void> {
    this.#turnSteps = 0
    this.#turnClosed = false
    this.#turnRecord = record
    // 上一轮若在工具检查点后中断，record 里会留下悬空调用；开始新轮前先补明确
    // 的 unknown 结果，保证派生历史始终有配对的 tool 消息。恢复路径（open）
    // 也会做同一件事，这里覆盖「同进程失败后继续」的情况。
    repairDanglingToolCalls(record)
    record.append('turn/start', {
      input: entry.content,
      ...(entry.source === undefined ? {} : { source: entry.source }),
    })
    // 纯文本也走同一条异步写入：写入口只有一个，图片的 inline→ref 归一留在
    // record 层，loop 不重复判断；带块时一并写入，字节仍只由上层提供引用。
    await record.appendUserMessage({
      content: entry.content,
      ...(entry.blocks === undefined ? {} : { blocks: entry.blocks }),
      ...(entry.source === undefined ? {} : { source: entry.source }),
    })
    const skeleton = binding.skeleton ?? DEFAULT_SKELETON
    const maxSteps = binding.maxSteps ?? DEFAULT_MAX_STEPS
    const indexOfNode = new Map(skeleton.map((node, index) => [node.id, index]))
    // 节点游标：react 节点在有工具调用时停在本节点，其它节点只走一步。
    let cursor = 0
    let lastCursor = -1
    let stepsInNode = 0
    while (cursor < skeleton.length) {
      const node = skeleton[cursor]!
      if (node.kind === 'stop') {
        this.#finishTurn(record, 'completed')
        return
      }
      if (cursor !== lastCursor) {
        lastCursor = cursor
        stepsInNode = 0
      }
      if (node.maxSteps !== undefined && stepsInNode >= node.maxSteps) {
        this.#finishTurn(record, 'failed')
        throw new Error(`agent loop node "${node.id}" exceeded maxSteps (${node.maxSteps})`)
      }
      if (this.#turnSteps >= maxSteps) {
        this.#finishTurn(record, 'failed')
        throw new Error(`agent loop exceeded maxSteps (${maxSteps}) without finishing the turn`)
      }
      this.#turnSteps += 1
      stepsInNode += 1
      record.append('step/start', { index: this.#turnSteps, phase: node.kind, node: node.id })
      // think/gate 不向模型提供工具，并把节点 prompt（gate 还要附上合法取值）
      // 追加到本步 system 文本；react 保留模式工具面，再叠节点自己的 allow/deny。
      const nodePrompt = node.kind === 'think'
        ? node.prompt
        : node.kind === 'gate'
          ? `${node.prompt}\nReply with exactly one of: ${Object.keys(node.routes).join(', ')}.`
          : undefined
      // 会话级选择在每次请求前重读：切换从下一次请求生效；正在流式执行的那一步
      // 已经用启动时的选择构造好请求，不受影响。节点级 provider/model 仍优先。
      const selection = binding.selection
      const route = {
        provider: node.provider ?? selection?.provider ?? binding.route.provider,
        model: node.model ?? selection?.model ?? binding.route.model,
      }
      // 会话级推理力度只覆盖这一层；maxTokens/temperature/stop 仍走绑定与
      // provider 默认值的原有合并。
      const controls = selection?.reasoningEffort === undefined
        ? binding.controls
        : { ...binding.controls, reasoningEffort: selection.reasoningEffort }
      const baseFilter = binding.toolFilter
      const toolFilter: LoopBinding['toolFilter'] = node.kind === 'react'
        ? (tool) => (baseFilter === undefined || baseFilter(tool)) && nodeToolsMatch(node.tools, tool.name)
        : node.kind === 'think' || node.kind === 'gate'
          ? () => false
          : baseFilter
      const stepBinding: LoopBinding = {
        ...binding,
        route,
        ...(controls === undefined ? {} : { controls }),
        ...(toolFilter === undefined ? {} : { toolFilter }),
        ...(nodePrompt === undefined
          ? {}
          : {
            systemPrompt: binding.systemPrompt === undefined
              ? nodePrompt
              : `${binding.systemPrompt}\n\n${nodePrompt}`,
          }),
      }
      const injected = host.takeInjected().map((injection) => injection.content)
      // 信号在建请求前就挂上：`prepareCall()` 的能力查询与随后的模型流共用它。
      const controller = new AbortController()
      this.#inflight = controller
      // 本步是否已经写出请求日志；请求构造阶段失败时没有，回放据此把该步记成
      // 「未发出请求」，而不是缺了请求证据的坏日志。
      let requestRecorded = false
      try {
        // 预算门（步骤入口）：resume 后已经超限、或上一步已用满时，这里直接失败，
        // 不构造请求、不调模型、不执行工具；step/end 失败终态由下面的 catch 补。
        const budgetAtStepStart = binding.budget === undefined ? undefined : budgetFailure(binding.budget)
        if (budgetAtStepStart !== undefined) throw new Error(budgetAtStepStart)
        // 屏障 3：下一步请求开始前，先把上一步的响应/结果与当前 step 记录落盘。
        await this.checkpoint(record, 'step')
        const built = await buildRequest({
          ctx: this.#ctx,
          agentId: agent.id,
          record,
          binding: stepBinding,
          injected,
          scopeKeys: scopeKeysOf(agent, binding),
          signal: controller.signal,
        })
        const { request } = built
        // header 与快照从同一份请求压出来：header 记 prepareCall() 的准备值，
        // 快照记非派生输入；快照 hash 与上一条相同则只写 hash。
        record.append('request/header', requestHeader(request, this.#turnSteps, built.imageTokens, built.imageBudget))
        record.append('request/snapshot', requestSnapshotEvent(record, built, this.#turnSteps))
        requestRecorded = true
        // 屏障 1：请求日志已写；必须在模型适配器构造/开始流之前落盘。
        await this.checkpoint(record, 'request')
        const parts: string[] = []
        const requested: Array<{ callId: string; name: string; arguments: string }> = []
        // provider 在回复流里带回的图片：先存成附件引用，随 assistant/message 的
        // blocks 写进日志；字节不进 record。
        const images: ImageAttachmentRef[] = []
        let finishReason: FinishReason | undefined
        let usage: LlmUsage | undefined
        // 终止事件已经写过 assistant/attempt 时置位，避免再记第二条。
        let attemptRecorded = false
        try {
          for await (const event of this.#ctx.llm.stream(request, { signal: controller.signal })) {
            if (event.type === 'text-delta') {
              parts.push(event.text)
              this.#ctx.emit('loop/delta', agent, event.text)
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
              usage = event.usage
            } else {
              // 终止事件是 error 或 aborted：先把它记进 record，再用带 failure
              // 的 LlmError 交给外层收尾。终止事件带的 usage 一并落盘——失败
              // 不代表没花 token，pricing 要靠它计入这次调用；预算也照样累加。
              const outcome = event.type === 'aborted' ? 'cancelled' : 'failed'
              addBudgetUsage(binding.budget, event.usage)
              record.append('assistant/attempt', {
                step: this.#turnSteps,
                outcome,
                error: `${event.code}: ${event.message}`,
                ...(event.usage === undefined ? {} : { usage: event.usage }),
              })
              attemptRecorded = true
              throw new LlmError(
                'LLM_PROVIDER_FAILED',
                `llm provider "${binding.route.provider}" ended with ${event.type}: ${event.message}`,
                { code: event.code, message: event.message },
              )
            }
          }
        } catch (error) {
          if (!attemptRecorded) {
            record.append('assistant/attempt', {
              step: this.#turnSteps,
              outcome: isAbort(error) ? 'cancelled' : 'failed',
              error: failureTextOf(error),
            })
          }
          throw error
        }
        // 注册表保证流以终止事件结束，因此走到这里一定有 done；保留兜底只为类型收窄。
        if (finishReason === undefined) throw new Error('llm stream ended without a done event')
        // 预算：先累加这次调用的 usage（没有 usage 就不猜），再判断是否超限。
        // 超限时把这次调用记成失败的 assistant/attempt（usage 照样落盘），并让本轮
        // 以预算错误失败：不写 assistant/message、不执行工具、不发下一步请求。
        if (binding.budget !== undefined) {
          addBudgetUsage(binding.budget, usage)
          const exceeded = budgetFailure(binding.budget)
          if (exceeded !== undefined) {
            record.append('assistant/attempt', {
              step: this.#turnSteps,
              outcome: 'failed',
              error: exceeded,
              ...(usage === undefined ? {} : { usage }),
            })
            throw new Error(exceeded)
          }
        }
        const reply = {
          text: parts.join(''),
          toolCalls: requested,
          finishReason,
          ...(usage === undefined ? {} : { usage }),
        }
        // assistant 的 blocks 与 tool/result 同形：文本块（有正文时）+ 图片引用。
        // 后续请求里适配器把 assistant 图片块映射成 `[image <id>]` 占位。
        const assistantBlocks = images.length === 0
          ? undefined
          : [
            ...(reply.text === '' ? [] : [{ type: 'text' as const, text: reply.text }]),
            ...images.map((attachment) => ({ type: 'image' as const, attachment })),
          ]
        if (reply.toolCalls.length === 0) {
          record.append('assistant/message', {
            content: reply.text,
            ...(usage === undefined ? {} : { usage }),
            ...(assistantBlocks === undefined ? {} : { blocks: assistantBlocks }),
          })
          const next = this.#nextNode(node, cursor, indexOfNode, reply.text)
          if (next === undefined) {
            const detail = node.kind === 'gate'
              ? `gate node "${node.id}" decision "${reply.text.trim()}" did not match routes`
              : `node "${node.id}" jumps to an unknown node`
            record.append('step/end', {
              index: this.#turnSteps,
              toolCalls: 0,
              outcome: 'failed',
              error: detail,
            })
            throw new Error(detail)
          }
          record.append('step/end', { index: this.#turnSteps, toolCalls: 0 })
          cursor = next
          continue
        }
        if (node.kind !== 'react') {
          // think/gate 不提供工具；模型仍要工具说明模式契约被破坏，不静默丢弃调用。
          const detail = `${node.kind} node "${node.id}" must not request tools`
          record.append('step/end', {
            index: this.#turnSteps,
            toolCalls: reply.toolCalls.length,
            outcome: 'failed',
            error: detail,
          })
          throw new Error(detail)
        }
        const toolCalls = reply.toolCalls.map((call) => ({
          callId: brandString<CallId>(call.callId),
          name: call.name,
          arguments: call.arguments,
        }))
        record.append('assistant/message', {
          content: reply.text,
          toolCalls,
          ...(usage === undefined ? {} : { usage }),
          ...(assistantBlocks === undefined ? {} : { blocks: assistantBlocks }),
        })
        // 屏障 2：带 tool calls 的 assistant 已记录；必须在任何顶层工具正文运行
        // 之前把调用落盘。flush 失败时不执行工具，本轮按检查点失败收场。
        await this.checkpoint(record, 'tool')
        const execution = await this.#ctx.tools.execute(reply.toolCalls, {
          signal: controller.signal,
          maxParallelToolCalls: binding.maxParallelToolCalls,
          scopes: scopeKeysOf(agent, binding),
          agent,
        }).catch((error: unknown) => {
          // 工具批执行失败（取消/内部异常）时，record 里已经有一条带 tool calls
          // 的 assistant；必须为每个调用补一条 isError 结果，否则下一轮请求会
          // 拿到「assistant 要调工具、后面却没有结果」的非法历史。
          const detail = error instanceof Error ? error.message : String(error)
          for (const call of reply.toolCalls) {
            record.append('tool/result', {
              callId: brandString<CallId>(call.callId),
              content: `tool execution failed: ${detail}`,
              isError: true,
            })
          }
          throw error
        })
        for (const result of execution.results) {
          // 工具可以返回图片：blocks 里只有已存在的引用，原样写进日志。
          record.append('tool/result', {
            callId: brandString<CallId>(result.callId),
            content: result.content,
            ...(result.isError ? { isError: true } : {}),
            ...(result.blocks === undefined ? {} : { blocks: result.blocks }),
          })
        }
        record.append('step/end', { index: this.#turnSteps, toolCalls: reply.toolCalls.length })
      } catch (error) {
        // 请求构造阶段的失败没有模型尝试：补一条失败终态再上抛；已经写出
        // header/snapshot 的失败由 assistant/attempt 记录，不在这里重复。
        // 检查点失败是例外：request/header 可能已写，但没有模型尝试，也要补
        // step/end（屏障 2 时 assistant/message 已写，同样需要失败终态）。
        if (!requestRecorded || error instanceof CheckpointFailure) {
          record.append('step/end', {
            index: this.#turnSteps,
            toolCalls: 0,
            outcome: isAbort(error) ? 'cancelled' : 'failed',
            error: failureTextOf(error),
          })
        }
        throw error
      } finally {
        if (this.#inflight === controller) this.#inflight = undefined
      }
    }
    this.#finishTurn(record, 'completed')
  }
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
