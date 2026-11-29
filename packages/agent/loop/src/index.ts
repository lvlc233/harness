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
  AgentOptions,
  CancelCause,
  InboxEntry,
} from '@new-harness/agent'
import type { CallId, Message, Record as RecordLog, RecordId } from '@new-harness/record'
import { LlmError } from '@new-harness/llm'
import type { FinishReason, LlmCallControls, LlmFailureCode, LlmMessage, LlmUsage } from '@new-harness/llm'
import type { LoopBinding } from './types.ts'

export * from './types.ts'

/** 一轮里允许的最大 step 数；防止工具调用死循环。 */
const DEFAULT_MAX_STEPS = 8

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
 * 把 record 派生出来的消息翻译成 llm 的消息形状。
 * @param message - record 派生的模型消息。
 * @returns 同角色的 llm 消息；tool 结果带上它应答的调用 id，assistant 带回 tool calls。
 */
function toLlmMessage(message: Message): LlmMessage {
  if (message.role === 'tool') {
    return { role: 'tool', content: message.content, toolCallId: message.callId }
  }
  if (message.role === 'assistant' && message.toolCalls !== undefined) {
    return {
      role: 'assistant',
      content: message.content,
      toolCalls: message.toolCalls.map((call) => ({
        callId: call.callId,
        name: call.name,
        arguments: call.arguments,
      })),
    }
  }
  return { role: message.role, content: message.content }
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

/** 非空字符串（去掉首尾空白后仍非空）。 */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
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
  const { record, route, maxSteps, maxParallelToolCalls, compact, toolFilter, scopeParents, systemPrompt, controls } = payload as {
    record?: unknown
    route?: unknown
    maxSteps?: unknown
    maxParallelToolCalls?: unknown
    compact?: unknown
    toolFilter?: unknown
    scopeParents?: unknown
    systemPrompt?: unknown
    controls?: unknown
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
  const parsedControls = readControls(controls)
  return {
    record: record as RecordId,
    route: { provider, model },
    ...(parsedControls === undefined ? {} : { controls: parsedControls }),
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
  }
}

/** 单个 agent 的一轮驱动：串行地取输入、调模型、写 record。 */
class LoopDriver implements AgentDriver {
  readonly #ctx: Context
  #payload: unknown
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
   */
  constructor(ctx: Context, payload: unknown) {
    this.#ctx = ctx
    this.#payload = payload
  }

  /**
   * 启动驱动循环；循环里的每一步失败都上报给 agent，不会让循环本身退出。
   * @param agent - 只读的 agent 视图，组装上下文时用作身份。
   * @param host - 取输入、上报失败与空闲的唯一通道。
   */
  start(agent: Agent, host: AgentDriverHost): void {
    // 循环自身意外抛出（不该发生）时也要落到 agent 的失败通道，而不是悬挂。
    void this.#run(agent, host).catch((error: unknown) => {
      host.fail(error)
      host.idle()
    })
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
          const cancelled = error instanceof Error
            && (error.name === 'AbortError' || /abort/i.test(error.message))
          this.#finishTurn(this.#turnRecord, cancelled ? 'cancelled' : 'failed')
        }
        host.fail(error)
        host.idle()
      }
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
   * 执行一轮：写用户消息，然后按 ReAct 跑 step 循环，直到模型不再请求工具。
   *
   * 每一步：context 组装材料 → `prepareCall(route, controls)` 合并显式参数、
   * provider 默认与模型上限 → 写 `request/header`（含当步工具名与生效的生成
   * 参数）→ 调模型 → 没有 tool calls 就收尾；有则把 assistant 的 tool calls
   * 写进 record、执行工具、把结果写回去，再进入下一步。
   *
   * `request/header` 每步都写（现有行为），记录的是这一步真正发出去的参数；
   * 会话恢复时 binding 来自当前配置面，因此以当前配置为准重新解析，而不是
   * 沿用旧 header（对应 DSH 的 waterfall 替换语义：新快照替换旧 header）。
   * @param agent - 只读的 agent 视图，作为上下文身份。
   * @param host - 取注入内容与上报状态。
   * @param record - 绑定的 record。
   * @param binding - 模型路由、显式生成参数与步数/并发策略。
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
    record.append('turn/start', {
      input: entry.content,
      ...(entry.source === undefined ? {} : { source: entry.source }),
    })
    record.append('user/message', { content: entry.content })
    const maxSteps = binding.maxSteps ?? DEFAULT_MAX_STEPS
    for (let step = 0; step < maxSteps; step += 1) {
      this.#turnSteps += 1
      record.append('step/start', { index: this.#turnSteps })
      const derived = record.deriveMessages().map(toLlmMessage)
      const messages = binding.compact === undefined ? derived : await binding.compact(derived)
      const injected = host.takeInjected().map((injection) => injection.content)
      const assembly = this.#ctx.context.assemble({
        agentId: agent.id,
        recordId: record.id,
        messages,
        injected,
        tools: this.#ctx.tools.schemas(binding.toolFilter, scopeKeysOf(agent, binding)),
      })
      // 生成参数每步重算：显式 controls 先于 provider 配置默认值，再落到模型
      // 上限；模型声明的 maxOutputTokens 会在这里物化成 maxTokens。`stop` 只有
      // 显式 controls 一层。信号在建请求前就挂上，适配器的能力查询也能被取消。
      const controller = new AbortController()
      this.#inflight = controller
      try {
        const prepared = await this.#ctx.llm.prepareCall(
          binding.route,
          binding.controls,
          controller.signal,
        )
        // 工具面来自组装结果，而不是重新问注册表：deferred 工具的过滤与 context
        // 层贡献的 schema 都在 assembly.tools 里定型，header 记的就是这一步真正
        // 发出去的工具名。没有工具时省略该字段，与旧日志形状保持兼容；生成参数
        // 未生效时同样省略，因此默认配置下 header 形状不变。
        record.append('request/header', {
          step: this.#turnSteps,
          provider: prepared.route.provider,
          model: prepared.route.model,
          ...(prepared.reasoningEffort === undefined ? {} : { reasoningEffort: prepared.reasoningEffort }),
          ...(prepared.maxTokens === undefined ? {} : { maxTokens: prepared.maxTokens }),
          ...(prepared.temperature === undefined ? {} : { temperature: prepared.temperature }),
          ...(prepared.stop === undefined ? {} : { stop: prepared.stop }),
          ...(assembly.tools.length === 0
            ? {}
            : { tools: assembly.tools.map((tool) => tool.name) }),
        })
        const system = [assembly.system, binding.systemPrompt ?? '']
          .filter((part) => part.length > 0)
          .join('\n\n')
        const requestMessages =
          system === ''
            ? assembly.messages
            : [{ role: 'system' as const, content: system }, ...assembly.messages]
        const parts: string[] = []
        const requested: Array<{ callId: string; name: string; arguments: string }> = []
        let finishReason: FinishReason | undefined
        let usage: LlmUsage | undefined
        // 终止事件已经写过 assistant/attempt 时置位，避免再记第二条。
        let attemptRecorded = false
        try {
          for await (const event of this.#ctx.llm.stream(
            {
              route: prepared.route,
              messages: requestMessages,
              tools: assembly.tools.length > 0 ? assembly.tools : undefined,
              ...(prepared.reasoningEffort === undefined
                ? {}
                : { reasoningEffort: prepared.reasoningEffort }),
              ...(prepared.maxTokens === undefined ? {} : { maxTokens: prepared.maxTokens }),
              ...(prepared.temperature === undefined ? {} : { temperature: prepared.temperature }),
              ...(prepared.stop === undefined ? {} : { stop: prepared.stop }),
            },
            { signal: controller.signal },
          )) {
            if (event.type === 'text-delta') {
              parts.push(event.text)
              this.#ctx.emit('loop/delta', agent, event.text)
            } else if (event.type === 'tool-call') {
              requested.push({ callId: event.callId, name: event.name, arguments: event.arguments })
            } else if (event.type === 'done') {
              finishReason = event.finishReason
              usage = event.usage
            } else {
              // 终止事件是 error 或 aborted：先把它记进 record，再用带 failure
              // 的 LlmError 交给外层收尾。
              const outcome = event.type === 'aborted' ? 'cancelled' : 'failed'
              record.append('assistant/attempt', {
                step: this.#turnSteps,
                outcome,
                error: `${event.code}: ${event.message}`,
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
            const cancelled = error instanceof Error
              && (error.name === 'AbortError' || /abort/i.test(error.message))
            const detail = error instanceof Error ? error.message : String(error)
            const code = failureCodeOf(error)
            record.append('assistant/attempt', {
              step: this.#turnSteps,
              outcome: cancelled ? 'cancelled' : 'failed',
              error: code === undefined ? detail : `${code}: ${detail}`,
            })
          }
          throw error
        }
        // 注册表保证流以终止事件结束，因此走到这里一定有 done；保留兜底只为类型收窄。
        if (finishReason === undefined) throw new Error('llm stream ended without a done event')
        const reply = {
          text: parts.join(''),
          toolCalls: requested,
          finishReason,
          ...(usage === undefined ? {} : { usage }),
        }
        if (reply.toolCalls.length === 0) {
          record.append('assistant/message', {
            content: reply.text,
            ...(usage === undefined ? {} : { usage }),
          })
          record.append('step/end', { index: this.#turnSteps, toolCalls: 0 })
          this.#finishTurn(record, 'completed')
          return
        }
        const toolCalls = reply.toolCalls.map((call) => ({
          callId: brandString<CallId>(call.callId),
          name: call.name,
          arguments: call.arguments,
        }))
        record.append('assistant/message', { content: reply.text, toolCalls, ...(usage === undefined ? {} : { usage }) })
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
          record.append('tool/result', {
            callId: brandString<CallId>(result.callId),
            content: result.content,
            ...(result.isError ? { isError: true } : {}),
          })
        }
        record.append('step/end', { index: this.#turnSteps, toolCalls: reply.toolCalls.length })
      } finally {
        if (this.#inflight === controller) this.#inflight = undefined
      }
    }
    this.#finishTurn(record, 'failed')
    throw new Error(`agent loop exceeded maxSteps (${maxSteps}) without finishing the turn`)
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

  /**
   * 在本 context 上提供 `agentLoop` service，并注册 driver 工厂。
   * @param ctx - 拥有该 service 的 context；须先挂载 agent、record 与 llm。
   */
  constructor(ctx: Context) {
    super(ctx, 'agentLoop')
    this.ctx.effect(() => {
      const unregister = this.ctx.agents.registerDriver(
        (options: AgentOptions) => new LoopDriver(this.ctx, options.driver),
      )
      return () => unregister()
    }, 'agentLoop.registerDriver()')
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
