/**
 * 基础组装的入口：按 profile 选出的 bundle 装好一个 context，再开会话、建一个
 * 可对话的 agent。
 *
 * 行的内容在 bundle 包里（`@new-harness/bundle-core` 等）；这里只保留入口职责：
 * 解析 `cwd` / `home`、按 profile 的 `bundles` 加载行、按 `compose` 打补丁、按
 * 顺序应用、打开或恢复会话、建 agent、把结果包成 `Harness`。不传
 * profile 时 bundle 顺序是 core → tools → host，与切片 1 的硬编码顺序一致。
 *
 * LLM 侧按描述符挂载 deepseek、anthropic 与 openai 兼容三个 provider，再读
 * `<home>/llm.json` 覆盖 baseURL、密钥环境变量名与模型元数据；配置诊断放在
 * `Harness.llmWarnings` 里，不阻止启动。
 *
 * CLI 与 Web 入口都只调用这里，不直接 import 各个 core 包；换入口时组装逻辑
 * 不重复。
 *
 * @module @new-harness/base
 */

import { Context } from 'cordis'
import type { AgentHandle } from '@new-harness/agent'
import { DEFAULT_ROUTE } from '@new-harness/bundle-core'
import type { BaseComposeInput, ModelSelection, SessionComposeInput } from '@new-harness/bundle-core'
import type { CompactionOutcome } from '@new-harness/compaction'
import { ensureHomeIdentity, resolveHarnessHome } from '@new-harness/home-paths'
import type { ModelRoute } from '@new-harness/llm'
import { assertModeCapabilities } from '@new-harness/loop'
import type { LoopBudgetState } from '@new-harness/loop'
import type { AgentMode } from '@new-harness/mode'
import type { PluginInfo } from '@new-harness/plugin'
import { join } from 'node:path'
import { DEFAULT_BUNDLE_NAMES, DEFAULT_PROFILE_NAME, applyRows, loadBundles, profileOverrides, resolveComposeRows, sandboxAccessFromConfig } from '@new-harness/profile'
import type { RowMount } from '@new-harness/profile'
import type { Record, RecordEvent } from '@new-harness/record'
import { createScope } from '@new-harness/scope'
import { normalizeSessionBudget } from '@new-harness/session-persistence'
import type { SessionBudget } from '@new-harness/session-persistence'
import type { Telemetry } from '@new-harness/telemetry'
import { SessionInbox } from './inbox.ts'
import type { QueuedMessage } from './inbox.ts'
import { assembleHarnessOptions } from './options.ts'

export { DEFAULT_ROUTE }
export { assembleHarnessOptions, resolveHarnessOptions } from './options.ts'
export type {
  HarnessAssemblyInput,
  HarnessExplicitLayer,
  HarnessSettingsLayer,
} from './options.ts'

import type { HarnessOptions } from '@new-harness/bundle-core'

// 组装层都是同一个 ModelSelection 形状；这里原样再导出，入口不用跨包 import。
export type { ModelSelection }
// Agent 模式是能力组织契约；入口只需要 id 与只读快照。
export type { AgentMode } from '@new-harness/mode'
// 预算与会话用量是入口/宿主共用的形状，同样从这里再导出。
export type { SessionBudget } from '@new-harness/session-persistence'
export { normalizeSessionBudget } from '@new-harness/session-persistence'
// 计划评审通道的类型也由入口直接使用（CLI 终端提问、Web 审批弹层）。
export type { PlanReviewDecision, PlanReviewRequest, PlanReviewer } from '@new-harness/bundle-core'

export type { HarnessOptions }
export { SessionInbox }
export type { QueuedMessage, SessionInboxOptions } from './inbox.ts'

/** 会话累计的 token 用量快照。 */
export interface BudgetUsage {
  /** 累计输入 token。 */
  readonly inputTokens: number
  /** 累计输出 token。 */
  readonly outputTokens: number
  /** 输入+输出合计。 */
  readonly totalTokens: number
}

/**
 * 从 record 事件里累计已记录的 token 用量。
 *
 * 只认 `assistant/attempt.usage`：用量属于真实 provider 调用，成功、失败、取消
 * 的尝试都花了 token，所以都计入。没有 usage 的事件跳过——不猜、不补零以外的值。
 * @param events - record 事件，按顺序。
 * @returns 输入/输出累计。
 */
function recordedUsage(events: readonly RecordEvent[]): { readonly inputTokens: number; readonly outputTokens: number } {
  let inputTokens = 0
  let outputTokens = 0
  for (const event of events) {
    if (event.type !== 'assistant/attempt') continue
    const usage = (event.data as { usage?: { inputTokens?: unknown; outputTokens?: unknown } }).usage
    if (usage === undefined) continue
    if (typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens)) {
      inputTokens += usage.inputTokens
    }
    if (typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens)) {
      outputTokens += usage.outputTokens
    }
  }
  return { inputTokens, outputTokens }
}

/** 一个装好的 harness。 */
export interface Harness {
  /** 承载所有服务的 context。 */
  readonly ctx: Context
  /** 对话入口。 */
  readonly agent: AgentHandle
  /** 当前会话的 record。 */
  readonly record: Record
  /** 会话 id，也是 record id。 */
  readonly sessionId: string
  /** harness home。 */
  readonly home: string
  /**
   * 当前模型选择的快照。
   *
   * 每次读取都给一份新对象：它能反映运行时切换，但调用方改它不影响会话。
   */
  readonly modelSelection: ModelSelection
  /**
   * 本次运行使用的 Agent 模式。
   *
   * 模式决定能力类型、组织方式与默认策略；它不包含 provider / 模型 / 工具名。
   */
  readonly mode: AgentMode
  /**
   * 切换本会话的 provider / 模型 / 推理力度。
   *
   * 先写会话头再改内存里的选择：写失败时选择保持原样并抛出。切换从**下一次
   * 模型请求**生效；已经构造好、正在流式执行的请求保持启动时的选择。loop 每步
   * 先读这份会话选择，没有 `selection` 的绑定才回落到绑定自己的 `route`。
   * @param selection - 新的选择；`reasoningEffort` 省略表示清掉会话级覆盖。
   * @returns 生效后的选择快照。
   */
  selectModel(selection: ModelSelection): Promise<ModelSelection>
  /**
   * 会话级计划是否激活。
   *
   * 它和模型选择一样是会话级状态：resume 与 fork 都保留；激活时下一次请求的
   * 系统提示词多一段计划策略（工具目录不变）。
   */
  readonly planning: boolean
  /**
   * 切换本会话的计划。
   *
   * 先写会话头再改内存状态：写失败时状态保持原样并抛出。切换从**下一次模型
   * 请求**生效；已经构造好、正在流式执行的请求不受影响。计划是软约束：
   * 它只追加系统提示词段，不改变工具目录；退出只能经人评审（`exit_plan`）
   * 或再次调用本方法。
   * @param active - 是否激活。
   * @returns 生效后的状态。
   */
  setPlanning(active: boolean): Promise<boolean>
  /**
   * 生效的会话 token 预算；没有设置时省略。
   *
   * 预算是会话累计语义：已用量来自 record 里 `assistant/attempt` 记录的 usage，
   * 恢复会话后仍然算数。
   */
  readonly budget?: SessionBudget
  /**
   * 会话累计已用 token（输入+输出）。
   *
   * 每次读取给一份新对象；没有预算设置时也会随着模型调用累加，便于状态面展示。
   */
  readonly budgetUsage: BudgetUsage
  /**
   * 设置或清除会话预算。
   *
   * 先写会话头再改内存状态：写失败时预算保持原样并抛出。设置从**下一次预算检查**
   * 生效；已经超限的会话在下一次请求前就会被拒绝。传 `undefined` 清除预算。
   * @param budget - 新预算；`undefined` 表示清除。
   * @returns 生效后的预算（清除后为 undefined）。
   */
  setBudget(budget: SessionBudget | undefined): Promise<SessionBudget | undefined>
  /**
   * 把一条消息排到当前轮之后（同一会话串行）。
   *
   * 队列只活在进程内：进程退出或本 harness 释放后消失，resume 不恢复；消息在
   * 自己真正执行时才写进 record（`user/message`，source 为 `queue`）。返回的
   * id 只用于排队期间列出/删除，执行后立即失效。
   * @param content - 非空文本。
   * @returns 入队后的投影。
   */
  queueMessage(content: string): QueuedMessage
  /** 列出尚未执行的排队消息；in-flight 的那条不在列表里。 */
  queuedMessages(): readonly QueuedMessage[]
  /**
   * 删除一条尚未执行的排队消息。
   * @param id - 队列 id。
   * @returns 是否删除成功；已经投递或不存在时 false。
   */
  removeQueuedMessage(id: string): boolean
  /**
   * 把一条用户消息注入**正在运行**的当前轮的下一步请求。
   *
   * 不新开轮：消息以 `user/message`（source `steer`）追加到当前轮的 record，
   * 下一次 step 组装历史时看到它；已经构造好的那一步请求不受影响。没有进行中
   * 的轮时返回 false，调用方据此报错。
   * @param content - 非空文本。
   * @returns 是否已注入当前轮。
   */
  steerMessage(content: string): Promise<boolean>
  /**
   * provider 配置的加载与 apply 诊断。
   *
   * 每条都带文件名与字段路径（例如
   * `llm.json: providers.openai.baseURL must start with "http://" or "https://"`）；
   * 配置文件缺失时为空数组，配置坏掉时 harness 仍可用。
   */
  readonly llmWarnings: readonly string[]
  /** profile 的 `compose` 覆盖里被忽略的条目（未知行、缺失锚点）。 */
  readonly composeWarnings: readonly string[]
  /** 本地遥测句柄；未启用时省略。 */
  readonly telemetry?: Telemetry
  /** 插件加载结果。 */
  readonly plugins: readonly PluginInfo[]
  /**
   * 立即压缩本会话历史一次（手动入口）。
   *
   * 只在 agent 空闲时执行：`running` / `stopping` 直接返回
   * `{ outcome: 'busy', reason: 'agent-not-idle' }`，不排队、不等空闲。手动入口
   * 不受 token 阈值门约束：低于阈值也会压，只要存在可安全替换的跨度；没有可压
   * 跨度时返回 `{ outcome: 'nothing', reason: 'nothing-to-compact' }`。压缩本身由
   * `ctx.compaction.compactNow()` 完成：record 里还有未闭合的轮、或摘要等待期间
   * 日志变了，同样返回 busy；写入检查点后 flush 失败时抛 `FLUSH_FAILED`，调用方
   * 不得当成已持久化。
   * @param signal - 取消信号；取消时压缩以 `CANCELLED` 失败。
   * @returns 压缩结果。
   */
  compactNow(signal?: AbortSignal): Promise<CompactNowOutcome>
  /** 释放 agent、flush 持久化并销毁 context。 */
  dispose(): Promise<void>
}

/** {@link Harness.compactNow} 的结果：服务的三种收尾，加上装配层的空闲门。 */
export type CompactNowOutcome =
  | CompactionOutcome
  | { readonly outcome: 'busy'; readonly reason: 'agent-not-idle' }
/** {@link composeHarness} 的结果：行已挂好，会话与 agent 还没建。 */
export interface ComposedHarness {
  /** 行共享的输入与行间状态。 */
  readonly input: BaseComposeInput
  /**
   * 开会话、建 agent 之后才挂的行。
   *
   * 已经过 profile `compose` 的打补丁；`createHarness` 在会话打开后应用它。
   */
  readonly sessionRows: readonly RowMount<SessionComposeInput>[]
  /** 工作目录。 */
  readonly cwd: string
  /** harness home。 */
  readonly home: string
  /** 解析出的模型路由。 */
  readonly route: ModelRoute
  /** 要打开或恢复的会话 id；没有时新建。 */
  readonly requestedSession?: string
  /** provider 配置诊断。 */
  readonly llmWarnings: readonly string[]
  /** profile 的 `compose` 覆盖诊断。 */
  readonly composeWarnings: readonly string[]
  /** 本地遥测句柄；未启用时省略。 */
  readonly telemetry?: Telemetry
  /** 插件加载结果。 */
  readonly plugins: readonly PluginInfo[]
}

/**
 * 建一个行组装输入；目录解析只在入口做一次。
 * @param options - 入口选项（行 config 已折回）。
 * @param cwd - 已解析的工作目录。
 * @param home - 已解析的 harness home。
 * @returns 所有 bundle 行共享的输入。
 */
function createComposeInput(options: HarnessOptions, cwd: string, home: string): BaseComposeInput {
  return {
    options,
    cwd,
    home,
    state: {
      route: DEFAULT_ROUTE,
      llmWarnings: [],
      plugins: [],
    },
  }
}

/**
 * 把 `sandbox` 行的 config 折进入口选项。
 *
 * `subprocess` 行排在 `sandbox` 行前面、只读入口选项，行 config 只挂在行上时
 * 会出现“sandbox 策略没装、子进程却按 windows-low 起”。这里按行 config 优先的
 * 同一套语义（`sandboxAccessFromConfig`）把生效文件访问级别写回选项，两个消费者拿到同一
 * 个值；行没写 config 时选项原样返回，flag 照旧生效。
 *
 * @param options - 入口选项。
 * @param rows - 组装后的行。
 * @returns 行 config 已折回的选项；没有变化时返回原对象。
 */
function effectiveOptions<R>(options: HarnessOptions, rows: readonly RowMount<R>[]): HarnessOptions {
  const sandboxRow = rows.find((row) => row.id === 'sandbox')
  if (sandboxRow === undefined) return options
  const sandbox = sandboxAccessFromConfig(sandboxRow.config, options.sandbox)
  return sandbox === options.sandbox ? options : { ...options, sandbox }
}

/**
 * 选项解析出的 home 目录。
 *
 * 显式 `home` 优先，否则按 `HARNESS_HOME` 与 `cwd` 解析。组装行与创建 home
 * 身份都用这一个结果，不在两处各算一份。
 * @param options - 已合成的入口选项。
 * @returns home 绝对路径。
 */
function optionsHome(options: HarnessOptions): string {
  return options.home ?? resolveHarnessHome(process.env, options.cwd ?? process.cwd())
}

/**
 * 按 profile 的 `bundles` / `compose` 把行挂进 context，不打开会话也不建 agent。
 *
 * bundle 名缺省或为空时用 {@link DEFAULT_BUNDLE_NAMES}（core → tools → host），
 * 顺序就是拆分前单函数的挂载顺序：core 的 `session` 行先解析出路由，
 * host 行最后挂系统提示、插件与压缩。
 *
 * profile 的覆盖链由 `profileOverrides()` 给出：`rows[]` 的 `config` / `disabled`
 * 先打，`compose` 后打（同 id 时 `compose` 胜），因此 `disabled` 能删掉任意
 * bundle 的行，`insert` 能跨 bundle 重排。没有 `compaction` 行时 `ctx.compaction`
 * 缺席：只装 core 的 profile 也能跑，手动压缩与自动压缩都不发生。
 *
 * 传进来的选项先过 {@link assembleHarnessOptions}：`{ profile }` 与已解析好的
 * 入口结果都接受，前者补上 profile 行的能力开关与 route/generation。
 *
 * @param ctx - 新建的 harness context。
 * @param options - 目录、模型、会话与 prompt 选项。
 * @returns 行已挂好后的组装结果。
 */
export async function composeHarness(
  ctx: Context,
  options: HarnessOptions = {},
): Promise<ComposedHarness> {
  const resolvedOptions = assembleHarnessOptions(options)
  const cwd = resolvedOptions.cwd ?? process.cwd()
  const home = optionsHome(resolvedOptions)
  const names = resolvedOptions.profile !== undefined && resolvedOptions.profile.bundles.length > 0
    ? resolvedOptions.profile.bundles
    : DEFAULT_BUNDLE_NAMES
  // 装了插件的 bundle 先在 profile 目录的 node_modules 里解析，再回落到宿主。
  // profile 自带目录时以它为准：非默认 profile 的 data home 就是 profile 目录。
  const profileDir = resolvedOptions.profile?.dir
    ?? join(home, 'profiles', resolvedOptions.profile?.name ?? DEFAULT_PROFILE_NAME)
  const bundles = await loadBundles<BaseComposeInput, SessionComposeInput>(names, { baseDir: profileDir })
  const profileChain = profileOverrides(bundles, resolvedOptions.profile)
  const composed = resolveComposeRows(bundles, profileChain)
  const composeWarnings = composed.warnings
  // 行 config 折回选项必须在 applyRows 之前：行按 config 优先挂，读选项的行
  // （subprocess）也要看到同一个值。
  const input = createComposeInput(effectiveOptions(resolvedOptions, composed.rows), cwd, home)
  await applyRows(ctx, composed.rows, input)
  return {
    input,
    sessionRows: composed.sessionRows,
    cwd: input.cwd,
    home: input.home,
    route: input.state.route,
    ...(input.state.requestedSession === undefined ? {} : { requestedSession: input.state.requestedSession }),
    llmWarnings: input.state.llmWarnings,
    composeWarnings,
    ...(input.state.telemetry === undefined ? {} : { telemetry: input.state.telemetry }),
    plugins: input.state.plugins,
  }
}

/**
 * 模式是否有能调用工具的阶段。
 *
 * 计划策略要求模型能调 `exit_plan`，所以只有 `tool-loop` 组织、或至少一个
 * 阶段是 `tool-loop` 的 `sequence` 才能开计划；纯 `single` 组织没有工具面。
 * @param mode - 已解析的模式。
 * @returns 存在工具循环阶段时为 true。
 */
function allowsToolLoop(mode: AgentMode): boolean {
  if (mode.organization.kind === 'tool-loop') return true
  if (mode.organization.kind === 'single') return false
  return mode.organization.phases.some((phase) => phase.organization.kind === 'tool-loop')
}

/**
 * 校验一次模型选择，返回规范化副本。
 *
 * 校验放在组装层而不是 loop 里，是为了让 `selectModel()` 的调用方立刻拿到明确
 * 错误，而不是等到下一次模型请求才以 `agent/error` 出现。
 * @param next - 调用方给的选择。
 * @returns 只含 provider / model / 可选 reasoningEffort 的副本。
 */
function normalizeSelection(next: ModelSelection): ModelSelection {
  if (typeof next.provider !== 'string' || next.provider.trim() === '') {
    throw new Error('model selection.provider must be a non-empty string')
  }
  if (typeof next.model !== 'string' || next.model.trim() === '') {
    throw new Error('model selection.model must be a non-empty string')
  }
  if (
    next.reasoningEffort !== undefined
    && (typeof next.reasoningEffort !== 'string' || next.reasoningEffort.trim() === '')
  ) {
    throw new Error('model selection.reasoningEffort must be a non-empty string')
  }
  return {
    provider: next.provider,
    model: next.model,
    ...(next.reasoningEffort === undefined ? {} : { reasoningEffort: next.reasoningEffort }),
  }
}

/** `createHarness` 的入口选项：在 `HarnessOptions` 之上增加内部的 staging 开关。 */
export interface CreateHarnessOptions extends HarnessOptions {
  /**
   * 只建 harness、不把模式写进会话头。
   *
   * 模式切换的 staging 阶段用它：元数据由宿主在两阶段提交里原子写；普通创建
   * 不能设置这个字段。
   */
  readonly deferModeMeta?: boolean
}

/**
 * 组装并启动一个 harness。
 * @param options - 目录、模型、会话与 prompt 选项，以及可选的 staging 开关。
 * @returns 装好的 harness。
 */
export async function createHarness(options: CreateHarnessOptions = {}): Promise<Harness> {
  // 入口与 `{ profile }` 两种输入都先合成一遍：profile 行的能力开关、route 与
  // generation 在这里补上，入口不再各算一份。
  const resolvedOptions = assembleHarnessOptions(options)
  // home 的身份由创建入口写一次：CLI/TUI/Web/hostd 都从这里创建 home。
  // 在组装行之前落盘；写失败直接抛出，不带着没有身份的 home 继续。
  const home = optionsHome(resolvedOptions)
  await ensureHomeIdentity(home)
  const ctx = new Context()
  const composed = await composeHarness(ctx, { ...resolvedOptions, home })
  // 模式由 core 的 `session` 行按 home 解析（内置 + `<home>/modes/*.md`）。
  // 没有 `session` 行就没有模式可执行：失败关闭，不猜缺省。
  const mode = composed.input.state.mode
  if (mode === undefined) {
    throw new Error('agent mode was not resolved; mount the core "session" row before createHarness()')
  }
  // 能力检查只有 loop 一处实现：启动时先跑一遍失败关闭（不让 harness 带着
  // 缺口启动），运行中每次组装也由 loop 再查一遍服务是否还在。
  assertModeCapabilities(ctx, mode)
  const persistence = ctx.sessionPersistence
  // resume 指定了具体 id 时它必须已经存在：找不到就报错，不新建同名空会话。
  const opened = await persistence.open(composed.requestedSession, {
    ...(resolvedOptions.resume === true && resolvedOptions.sessionId !== undefined
      ? { mustExist: true }
      : {}),
  })
  // 恢复一个已存在的会话却只能落到缺省模式：当前格式建会话时必写 mode，这只
  // 可能是坏头/旧格式。直接报错，不把 react 冒充成它的模式。
  if (!opened.created && composed.input.state.modeSource === 'default') {
    throw new Error(
      `session "${opened.sessionId}" header has no mode; cannot resume a session without a recorded mode`,
    )
  }
  const deferModeMeta = options.deferModeMeta === true
  if (opened.created) {
    if (!deferModeMeta) {
      await persistence.updateMeta(opened.sessionId, {
        provider: composed.route.provider,
        model: composed.route.model,
        mode: mode.id,
      })
    }
  } else if (resolvedOptions.mode !== undefined && !deferModeMeta) {
    // 入口显式选了模式：把它写回会话头，下一次 resume 才能沿用本次选择。
    await persistence.updateMeta(opened.sessionId, { mode: mode.id })
  }
  // 预算：显式选项优先并写回会话头；没有显式值时沿用恢复出来的预算。
  const explicitBudget = composed.input.options.budget === undefined
    ? undefined
    : normalizeSessionBudget(composed.input.options.budget)
  const budget: SessionBudget | undefined = explicitBudget ?? composed.input.state.budget
  if (explicitBudget !== undefined) {
    await persistence.updateMeta(opened.sessionId, { budget: explicitBudget })
  }
  // 已用量从 record 重建：恢复/重启后累计仍然算数；失败尝试的 usage 也计入。
  const recorded = recordedUsage(opened.record.events())
  const budgetState: LoopBudgetState = {
    ...(budget === undefined ? {} : { limits: budget }),
    used: { inputTokens: recorded.inputTokens, outputTokens: recorded.outputTokens },
  }
  // 计划服务由 core 的 planning 行提供；profile 用 compose 删掉那行时缺席，
  // 此时 Harness 仍可使用，只是没有计划（getter false、setPlanning 报错）。
  const planningService = ctx.get('planning')
  // 计划是独立会话策略，不是模式：会话头明确写过 true/false 时以它为准（resume
  // 保留用户选择）；从未写过时由模式的 policies.planning 决定初始值。策略要求
  // 模型能调 exit_plan，所以没有任何 tool-loop 阶段的模式（chat 这种 single）
  // 不能带 planning 启动。
  const initialPlanning = composed.input.state.planning
    ?? mode.policies?.planning === true
  if (initialPlanning && !allowsToolLoop(mode)) {
    throw new Error(
      `planning is active but agent mode "${mode.id}" has no tool-loop phase; exit_plan cannot be called in a single-only organization`,
    )
  }
  planningService?.attach(opened.sessionId, initialPlanning)
  // 会话级模型选择：恢复出来的选择优先带推理力度，但显式生成参数在场时以它为准。
  const persisted = composed.input.state.sessionModel
  const persistedEffort = persisted?.reasoningEffort
  const selection: ModelSelection = {
    provider: composed.route.provider,
    model: composed.route.model,
    ...(persistedEffort === undefined || composed.input.options.generation?.reasoningEffort !== undefined
      ? {}
      : { reasoningEffort: persistedEffort }),
  }
  /** 当前选择的快照；每次给新对象，调用方改它不影响会话。 */
  const snapshotSelection = (): ModelSelection => ({
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
  })
  // harness 根域：所有 agent 的域都挂在它下面，工具按域链从这里继承。
  // 它只提供挂载点，不连归属边——归属边由 agent 的 parent 决定。
  const harnessScope = createScope(ctx, 'harness')
  const agent = await ctx.agents.create({
    domain: harnessScope,
    driver: {
      record: opened.record.id,
      mode,
      route: composed.route,
      // loop 每步重读这个对象；selectModel() 原地更新它。
      selection,
      ...(mode.prompt === undefined ? {} : { systemPrompt: mode.prompt }),
      ...(composed.input.options.generation === undefined
        ? {}
        : { controls: composed.input.options.generation }),
      // loop 每步读这个对象：limits 可被 setBudget 更新，used 由 loop 累加。
      budget: budgetState,
    },
  })
  ;(agent.agent as typeof agent.agent & { sessionId?: string }).sessionId = opened.sessionId
  await applyRows(ctx, composed.sessionRows, { ...composed.input, opened, agent })
  // 排队是进程内状态：只挂在本次 harness 的内存里，随释放丢弃。
  const inbox = new SessionInbox({ agent })

  let disposed = false
  return {
    ctx,
    agent,
    record: opened.record,
    sessionId: opened.sessionId,
    home: composed.home,
    mode,
    get modelSelection(): ModelSelection {
      return snapshotSelection()
    },
    selectModel: async (next: ModelSelection): Promise<ModelSelection> => {
      const normalized = normalizeSelection(next)
      // 先落会话头：写失败时不改内存里的选择，调用方拿到的错误对应「没切换」。
      await ctx.sessionPersistence.updateMeta(opened.sessionId, {
        provider: normalized.provider,
        model: normalized.model,
        reasoningEffort: normalized.reasoningEffort,
      })
      selection.provider = normalized.provider
      selection.model = normalized.model
      if (normalized.reasoningEffort === undefined) delete selection.reasoningEffort
      else selection.reasoningEffort = normalized.reasoningEffort
      return snapshotSelection()
    },
    get planning(): boolean {
      return planningService?.active === true
    },
    setPlanning: async (active: boolean): Promise<boolean> => {
      if (planningService === undefined) {
        throw new Error('planning is not available in this harness (the planning row is not mounted)')
      }
      // 计划策略要求模型能调 exit_plan；single-only 模式没有工具面，开了也执行
      // 不了，直接拒绝而不是让下一次请求带着一条无法执行的策略。
      if (active && !allowsToolLoop(mode)) {
        throw new Error(
          `planning requires a tool-loop phase; agent mode "${mode.id}" has none (exit_plan cannot be called)`,
        )
      }
      return await planningService.set(active)
    },
    get budget(): SessionBudget | undefined {
      return budgetState.limits
    },
    get budgetUsage(): BudgetUsage {
      const inputTokens = budgetState.used.inputTokens
      const outputTokens = budgetState.used.outputTokens
      return Object.freeze({ inputTokens, outputTokens, totalTokens: inputTokens + outputTokens })
    },
    setBudget: async (next: SessionBudget | undefined): Promise<SessionBudget | undefined> => {
      const normalized = next === undefined ? undefined : normalizeSessionBudget(next)
      // 先落会话头：写失败时不改内存里的预算，调用方拿到的错误对应「没设置」。
      await ctx.sessionPersistence.updateMeta(opened.sessionId, { budget: normalized })
      if (normalized === undefined) delete budgetState.limits
      else budgetState.limits = normalized
      return normalized
    },
    queueMessage: (content: string): QueuedMessage => inbox.enqueue(content),
    queuedMessages: (): readonly QueuedMessage[] => inbox.list(),
    removeQueuedMessage: (id: string): boolean => inbox.remove(id),
    steerMessage: async (content: string): Promise<boolean> => {
      if (typeof content !== 'string' || content.trim() === '') {
        throw new Error('steer message must be non-empty text')
      }
      const loop = ctx.get('agentLoop')
      if (loop === undefined) {
        throw new Error('steering is not available in this harness (the agent-loop row is not mounted)')
      }
      return await loop.steer(agent.agent, content)
    },
    llmWarnings: composed.llmWarnings,
    composeWarnings: composed.composeWarnings,
    ...(composed.telemetry === undefined ? {} : { telemetry: composed.telemetry }),
    plugins: composed.plugins,
    compactNow: async (signal?: AbortSignal): Promise<CompactNowOutcome> => {
      // 空闲门在这里：压缩服务只管 record 的互斥与写前再验，agent 的生命周期由装配层判。
      if (agent.agent.phase !== 'idle') return { outcome: 'busy', reason: 'agent-not-idle' }
      const compaction = ctx.get('compaction')
      if (compaction === undefined) {
        throw new Error(
          'compaction is not available in this harness (the compaction row is not mounted)',
        )
      }
      return await compaction.compactNow(opened.record, {
        ...(signal === undefined ? {} : { signal }),
      })
    },
    dispose: async (): Promise<void> => {
      if (disposed) return
      disposed = true
      inbox.dispose()
      await agent.dispose()
      // 与拆分前一致：先落一次持久化，再让 fiber 级联卸载行与监听。
      await ctx.sessionPersistence.flush()
      await ctx.fiber.dispose()
    },
  }
}
