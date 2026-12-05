/**
 * 基础组装的入口：按 profile 选出的 bundle 装好一个 context，再开会话、建一个
 * 可对话的 agent。
 *
 * 行的内容在 bundle 包里（`@new-harness/bundle-core` 等）；这里只保留入口职责：
 * 解析 `cwd` / `home`、按 profile 的 `bundles` 加载行、按 `compose` 打补丁、按
 * 顺序应用、打开或恢复会话、按 preset 建 agent、把结果包成 `Harness`。不传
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
import type { BaseComposeInput, HistoryCompactor, ModelSelection, SessionComposeInput } from '@new-harness/bundle-core'
import { resolveHarnessHome } from '@new-harness/home-paths'
import type { ModelRoute } from '@new-harness/llm'
import type { LoopBudgetState } from '@new-harness/loop'
import type { PluginInfo } from '@new-harness/plugin'
import { getPreset } from '@new-harness/preset'
import type { Preset } from '@new-harness/preset'
import { listSessions, readSessionMeta } from '@new-harness/session-persistence-jsonl'
import { join } from 'node:path'
import { DEFAULT_BUNDLE_NAMES, DEFAULT_PROFILE_NAME, applyRows, loadBundles, profileOverrides, resolveComposeRows, sandboxModeFromConfig } from '@new-harness/profile'
import type { ComposeOverride, RowMount } from '@new-harness/profile'
import type { Record, RecordEvent } from '@new-harness/record'
import { scopeOf } from '@new-harness/scope'
import { normalizeSessionBudget } from '@new-harness/session-persistence'
import type { SessionBudget } from '@new-harness/session-persistence'
import type { Telemetry } from '@new-harness/telemetry'
import { ScopedTools } from '@new-harness/tools'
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
 * 只认 `assistant/message` 与 `assistant/attempt` 的 `usage`；失败尝试也花了 token，
 * 所以计入。没有 usage 的事件跳过——不猜、不补零以外的值。
 * @param events - record 事件，按顺序。
 * @returns 输入/输出累计。
 */
function recordedUsage(events: readonly RecordEvent[]): { readonly inputTokens: number; readonly outputTokens: number } {
  let inputTokens = 0
  let outputTokens = 0
  for (const event of events) {
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') continue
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
   * 切换本会话的 provider / 模型 / 推理力度。
   *
   * 先写会话头再改内存里的选择：写失败时选择保持原样并抛出。切换从**下一次
   * 模型请求**生效；已经构造好、正在流式执行的请求保持启动时的选择。节点级
   * provider/model 仍然优先于这里的选择。
   * @param selection - 新的选择；`reasoningEffort` 省略表示清掉会话级覆盖。
   * @returns 生效后的选择快照。
   */
  selectModel(selection: ModelSelection): Promise<ModelSelection>
  /**
   * 计划模式当前是否激活。
   *
   * 它和模型选择一样是会话级状态：resume 与 fork 都保留；激活时下一次请求的
   * 系统提示词多一段计划策略（工具目录不变）。
   */
  readonly planMode: boolean
  /**
   * 切换本会话的计划模式。
   *
   * 先写会话头再改内存状态：写失败时状态保持原样并抛出。切换从**下一次模型
   * 请求**生效；已经构造好、正在流式执行的请求不受影响。计划模式是软约束：
   * 它只追加系统提示词段，不改变工具目录；退出只能经人评审（`exit_plan_mode`）
   * 或再次调用本方法。
   * @param active - 是否激活。
   * @returns 生效后的状态。
   */
  setPlanMode(active: boolean): Promise<boolean>
  /**
   * 生效的会话 token 预算；没有设置时省略。
   *
   * 预算是会话累计语义：已用量来自 record 里已记录的 usage，恢复会话后仍然算数。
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
   * `llm.json: providers.openai.models[0].id must be a non-empty string`）；
   * 配置文件缺失时为空数组，配置坏掉时 harness 仍可用。
   */
  readonly llmWarnings: readonly string[]
  /** profile 的 `compose` 覆盖里被忽略的条目（未知行、缺失锚点）。 */
  readonly composeWarnings: readonly string[]
  /** 本地遥测句柄；未启用时省略。 */
  readonly telemetry?: Telemetry
  /** 插件加载结果。 */
  readonly plugins: readonly PluginInfo[]
  /** 释放 agent、flush 持久化并销毁 context。 */
  dispose(): Promise<void>
}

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
  /** 解析出的 preset；没有时为 undefined。 */
  readonly preset?: Preset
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
  /** 历史压缩函数；没有 `compaction` 行时省略，driver 自行处理。 */
  readonly compact?: HistoryCompactor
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
 * 同一套语义（`sandboxModeFromConfig`）把生效模式写回选项，两个消费者拿到同一
 * 个值；行没写 config 时选项原样返回，flag 照旧生效。
 *
 * @param options - 入口选项。
 * @param rows - 组装后的行。
 * @returns 行 config 已折回的选项；没有变化时返回原对象。
 */
function effectiveOptions<R>(options: HarnessOptions, rows: readonly RowMount<R>[]): HarnessOptions {
  const sandboxRow = rows.find((row) => row.id === 'sandbox')
  if (sandboxRow === undefined) return options
  const sandbox = sandboxModeFromConfig(sandboxRow.config, options.sandbox)
  return sandbox === options.sandbox ? options : { ...options, sandbox }
}

/**
 * 找本次组装要用的模式：显式 preset 优先；恢复会话时回落到会话头记录的
 * preset。这里只用于在挂行之前拿到 `rows` 覆盖，模式本身仍由 core 的 session
 * 行加载（两处读同一个文件，错误语义与返回的 `Preset` 一致）。
 * @param options - 已合成的入口选项。
 * @param home - harness home。
 * @returns 模式；没有指定/恢复不到时 undefined。
 */
async function requestedPreset(options: HarnessOptions, home: string): Promise<Preset | undefined> {
  let name = options.preset
  if (name === undefined && (options.sessionId !== undefined || options.resume === true)) {
    const sessionId = options.sessionId ?? (await listSessions(home))[0]?.id
    if (sessionId !== undefined) {
      try {
        name = (await readSessionMeta(home, sessionId)).preset
      } catch {
        // 坏会话头由 core 的 session 行在挂载时明确报错；这里不替它猜。
      }
    }
  }
  return name === undefined ? undefined : await getPreset(home, name)
}

/**
 * 把模式的 `rows` 折成 compose 覆盖。profile 的覆盖先应用，这里返回的覆盖
 * 排在后面，因此模式最后覆盖。重复 id 记 warning，最后一次声明生效。
 * @param preset - 当前模式。
 * @returns 覆盖与组装期 warning。
 */
function presetOverrides(preset: Preset | undefined): {
  readonly overrides: readonly ComposeOverride[]
  readonly enabled: ReadonlySet<string>
  readonly warnings: readonly string[]
} {
  if (preset?.rows === undefined || preset.rows.length === 0) {
    return { overrides: [], enabled: new Set(), warnings: [] }
  }
  const overrides: ComposeOverride[] = []
  const warnings: string[] = []
  const enabled = new Set<string>()
  const seen = new Set<string>()
  for (const row of preset.rows) {
    if (seen.has(row.id)) {
      warnings.push(`preset "${preset.name}": duplicate row "${row.id}"; last declaration wins`)
    }
    seen.add(row.id)
    if (row.disabled === false) enabled.add(row.id)
    else enabled.delete(row.id)
    overrides.push({
      id: row.id,
      ...(row.disabled === true ? { disabled: true } : {}),
      ...(row.config === undefined ? {} : { config: row.config }),
    })
  }
  return { overrides, enabled, warnings }
}

/**
 * 按 profile 的 `bundles` / `compose` 把行挂进 context，不打开会话也不建 agent。
 *
 * bundle 名缺省或为空时用 {@link DEFAULT_BUNDLE_NAMES}（core → tools → host），
 * 顺序就是拆分前单函数的挂载顺序：core 的 `session` 行先解析出路由与 preset，
 * tools 行才读得到 `state.preset`，host 行最后挂系统提示、插件与压缩。
 *
 * profile 的覆盖链由 `profileOverrides()` 给出：`rows[]` 的 `config` / `disabled`
 * 先打，`compose` 后打（同 id 时 `compose` 胜），因此 `disabled` 能删掉任意
 * bundle 的行，`insert` 能跨 bundle 重排。没有 `compaction` 行时 `compact` 为
 * undefined：只装 core 的 profile 也能跑，driver 不传压缩函数即可。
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
  const home = resolvedOptions.home ?? resolveHarnessHome(process.env, cwd)
  const names = resolvedOptions.profile !== undefined && resolvedOptions.profile.bundles.length > 0
    ? resolvedOptions.profile.bundles
    : DEFAULT_BUNDLE_NAMES
  // 装了插件的 bundle 先在 profile 目录的 node_modules 里解析，再回落到宿主。
  // profile 自带目录时以它为准：非默认 profile 的 data home 就是 profile 目录。
  const profileDir = resolvedOptions.profile?.dir
    ?? join(home, 'profiles', resolvedOptions.profile?.name ?? DEFAULT_PROFILE_NAME)
  const bundles = await loadBundles<BaseComposeInput, SessionComposeInput>(names, { baseDir: profileDir })
  // profile 先、模式 rows 后：模式比 profile 更具体，最后覆盖。未知 row / 坏
  // config 的诊断由 compose / 模式解析各自给出，不静默吞。
  const presetForRows = await requestedPreset(resolvedOptions, home)
  const presetRows = presetOverrides(presetForRows)
  const profileChain = profileOverrides(bundles, resolvedOptions.profile)
    // 模式显式 `disabled: false` 是比 profile 更具体的启用意图：先摘掉 profile
    // 里对同一行的 disabled，避免行在应用模式覆盖之前就被删除。
    .filter((override) => !(override.disabled === true && presetRows.enabled.has(override.id)))
  const composed = resolveComposeRows(bundles, [
    ...profileChain,
    ...presetRows.overrides,
  ])
  const composeWarnings = [...composed.warnings, ...presetRows.warnings]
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
    ...(input.state.preset === undefined ? {} : { preset: input.state.preset }),
    ...(input.state.requestedSession === undefined ? {} : { requestedSession: input.state.requestedSession }),
    llmWarnings: input.state.llmWarnings,
    composeWarnings,
    ...(input.state.telemetry === undefined ? {} : { telemetry: input.state.telemetry }),
    plugins: input.state.plugins,
    ...(input.state.compact === undefined ? {} : { compact: input.state.compact }),
  }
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

/**
 * 组装并启动一个 harness。
 * @param options - 目录、模型、会话与 prompt 选项。
 * @returns 装好的 harness。
 */
export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  // 入口与 `{ profile }` 两种输入都先合成一遍：profile 行的能力开关、route 与
  // generation 在这里补上，入口不再各算一份。
  const resolvedOptions = assembleHarnessOptions(options)
  const ctx = new Context()
  const composed = await composeHarness(ctx, resolvedOptions)
  const persistence = ctx.sessionPersistence
  const opened = await persistence.open(composed.requestedSession)
  if (opened.created) {
    await persistence.updateMeta(opened.sessionId, {
      provider: composed.route.provider,
      model: composed.route.model,
      ...(composed.preset?.name === undefined ? {} : { preset: composed.preset.name }),
      ...(composed.preset?.skeleton === undefined ? {} : { skeleton: composed.preset.skeleton }),
    })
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
  // 计划模式服务由 core 的 plan-mode 行提供；profile 用 compose 删掉那行时缺席，
  // 此时 Harness 仍可使用，只是没有计划模式（getter false、setPlanMode 报错）。
  const planModeService = ctx.get('planMode')
  planModeService?.attach(opened.sessionId, composed.input.state.planMode === true)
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
  const harnessScope = ctx.scopes.root()
  const preset = composed.preset
  const agent = await ctx.agents.create({
    parent: harnessScope,
    setup: (agentCtx, created) => {
      const scopeKey = scopeOf(agentCtx)?.key ?? String(created.id)
      const scoped = new ScopedTools(ctx.tools, scopeKey, [harnessScope.key])
      ;(created as typeof created & { scopedTools?: ScopedTools }).scopedTools = scoped
      if (preset?.tools !== undefined) {
        const fallback = preset.tools.fallback ?? 'deny'
        if (fallback === 'allow') {
          if (preset.tools.deny !== undefined) scoped.restrict({ deny: preset.tools.deny })
        } else {
          scoped.restrict({
            allow: preset.tools.allow ?? [],
            ...(preset.tools.deny === undefined ? {} : { deny: preset.tools.deny }),
          })
        }
      }
    },
    driver: {
      record: opened.record.id,
      route: composed.route,
      // loop 每步重读这个对象；selectModel() 原地更新它。
      selection,
      ...(composed.input.options.generation === undefined
        ? {}
        : { controls: composed.input.options.generation }),
      ...(composed.compact === undefined ? {} : { compact: composed.compact }),
      ...(preset?.maxSteps === undefined ? {} : { maxSteps: preset.maxSteps }),
      ...(preset?.skeleton === undefined ? {} : { skeleton: preset.skeleton }),
      // loop 每步读这个对象：limits 可被 setBudget 更新，used 由 loop 累加。
      budget: budgetState,
    },
  })
  const agentScope = scopeOf(agent.agent.ctx)
  if (agentScope !== undefined) ctx.scopes.adopt(agentScope)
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
    get planMode(): boolean {
      return planModeService?.active === true
    },
    setPlanMode: async (active: boolean): Promise<boolean> => {
      if (planModeService === undefined) {
        throw new Error('plan mode is not available in this harness (the plan-mode row is not mounted)')
      }
      return await planModeService.set(active)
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
