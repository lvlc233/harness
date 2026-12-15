/**
 * host 行：宿主侧集成——环境、子 agent、遥测、system prompt、插件、压缩，
 * 以及会话打开之后才挂的标题、feedback、schedule 与 goal 工具。
 *
 * `rows` 的顺序等价于拆分前 `@new-harness/base` 单函数里的挂载顺序：
 * environment → subagents → delegate → team → telemetry → system-prompt
 * → project-instructions → plugins → compaction。其中 environment 在拆分前排在
 * AgentRegistry 之前、plugins 排在 web/sandbox/shell 之前；这些行只登记 hook、
 * 监听与工具，不依赖兄弟行的挂载先手，所以整批排在 core 与 tools 之后行为不变。
 *
 * `sessionRows` 是原来的尾巴：标题在 `persistence.open()` 之后才写得进元数据，
 * feedback 要 sessionId，schedule 要已创建的 agent，goal 要 home；因此它们由
 * `createHarness` 在开会话、建 agent 之后单独挂。
 *
 * 压缩是服务：`compaction` 行挂 `ctx.compaction`，把历史折叠与消息渲染注入成
 * record 的 `deriveMessageEntries()` 与 loop 的 `toLlmMessage()`，再把 loop 的
 * 两个请求前事件桥接到 `compact()`；自动压缩因此只在一步真正发请求前发生。
 *
 * @module @new-harness/bundle-host
 */

import type { BaseComposeInput, SessionComposeInput } from '@new-harness/bundle-core'
import { COMPACTION_CONFIG_SCHEMA, Compaction, DEFAULT_HISTORY_BUDGET_TOKENS } from '@new-harness/compaction'
import type { CompactionConfig } from '@new-harness/compaction'
import { formatInstructions, loadInstructions } from '@new-harness/agent-instructions'
import { mountEnvironmentContext } from '@new-harness/environment-context'
import { mountFeedbackTool } from '@new-harness/feedback'
import { mountGoalTools } from '@new-harness/goal'
import { toLlmMessage } from '@new-harness/loop'
import { mountPresent } from '@new-harness/present'
import { PluginHost, RecordViews } from '@new-harness/plugin'
import { deriveMessageEntries } from '@new-harness/record'
import type { ProfileBundle, RowMount } from '@new-harness/profile'
import { mountScheduleTools } from '@new-harness/schedule'
import { watchAutoTitle } from '@new-harness/session-title'
import { SubagentRuntime } from '@new-harness/subagent'
import { LocalSubagentProvider } from '@new-harness/subagent-local'
import { attachTelemetry } from '@new-harness/telemetry'
import { SubagentDelegateTool } from '@new-harness/tool-subagent'
import { TeamTools } from '@new-harness/tool-team'

/** 默认 system prompt；显式选项缺席时使用。 */
const DEFAULT_SYSTEM_PROMPT = [
  'You are a coding agent running inside new-harness.',
  'Keep answers short; show what you changed and any command output that matters.',
].join(' ')

/** 布尔开关行共用的 config schema：只有一个 `enabled`。 */
const ENABLED_CONFIG_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({
  type: 'object',
  properties: Object.freeze({ enabled: Object.freeze({ type: 'boolean', default: true }) }),
  additionalProperties: false,
})

/** `telemetry` 行的 config schema：默认关闭，所以缺省值是 false。 */
const TELEMETRY_CONFIG_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({
  type: 'object',
  properties: Object.freeze({ enabled: Object.freeze({ type: 'boolean', default: false }) }),
  additionalProperties: false,
})

/** `system-prompt` 行的 config schema。 */
const SYSTEM_PROMPT_CONFIG_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({
  type: 'object',
  properties: Object.freeze({ text: Object.freeze({ type: 'string', minLength: 1 }) }),
  additionalProperties: false,
})

/**
 * 读开关行的 `enabled`：行 config 优先，没写时回落到入口选项。
 * @param config - `compose` 交给该行的配置。
 * @param fallback - 入口选项里的同名字段；只有显式 false 才关闭。
 * @returns 该能力是否挂载。
 */
function rowEnabled(
  config: Readonly<Record<string, unknown>> | undefined,
  fallback: boolean | undefined,
): boolean {
  const enabled = config?.enabled
  if (typeof enabled === 'boolean') return enabled
  return fallback !== false
}

/**
 * 读 `system-prompt` 行的文本：行 config 优先，没写时回落到入口选项。
 * @param config - 行配置里的 `text`。
 * @param fallback - 入口选项的 `systemPrompt`。
 * @returns 非空文本；都没指定时为 undefined。
 */
function rowText(
  config: Readonly<Record<string, unknown>> | undefined,
  fallback: string | undefined,
): string | undefined {
  const text = config?.text
  if (typeof text === 'string' && text !== '') return text
  return fallback
}

/**
 * host 行：不依赖已打开会话的宿主集成。
 *
 * 这些行可以读 `state.route`（core 的 `session` 行产出），
 * 但不能读 `opened` 或 `agent`——那是 {@link sessionRows} 的输入。
 *
 * 带 `configSchema` 的行会消费 `compose` 传进来的 `config`（第三个参数）：行
 * config 优先，没写的字段回落到 `input.options`，因此不传 profile 时行为与
 * 之前完全一致。
 */
export const rows: readonly RowMount<BaseComposeInput>[] = Object.freeze([
  {
    id: 'environment',
    configSchema: ENABLED_CONFIG_SCHEMA,
    mount: (ctx, input, config) => rowEnabled(config, input.options.environment)
      ? mountEnvironmentContext(ctx, { cwd: input.cwd })
      : undefined,
  },
  {
    // 状态上屏的唯一通道：目录与协议进系统提示词，present 事件由 loop 结算。
    // 它不注册工具，所以没有工具面的 chat 也能用。
    id: 'present',
    configSchema: ENABLED_CONFIG_SCHEMA,
    mount: (ctx, input, config) => rowEnabled(config, true)
      ? mountPresent(ctx, { cwd: input.cwd })
      : undefined,
  },
  {
    id: 'subagents',
    configSchema: ENABLED_CONFIG_SCHEMA,
    mount: (ctx, input, config) => {
      if (!rowEnabled(config, input.options.subagents)) {
        input.state.subagents = false
        return
      }
      const subagents = new SubagentRuntime(ctx)
      subagents.registerProvider(new LocalSubagentProvider(ctx, {
        route: input.state.route,
        home: input.home,
        root: input.cwd,
      }))
      input.state.subagents = true
    },
  },
  {
    // 依赖 `subagents` 行：profile 可以用 compose 把那一行删掉，这时 delegate 与
    // team 必须先于工具声明退出，否则会挂上用不到的 ctx.subagents。
    id: 'delegate',
    mount: (ctx, input) => {
      if (input.state.subagents !== true) return
      new SubagentDelegateTool(ctx)
    },
  },
  {
    id: 'team',
    configSchema: ENABLED_CONFIG_SCHEMA,
    mount: (ctx, input, config) => {
      if (input.state.subagents !== true || !rowEnabled(config, input.options.team)) return
      new TeamTools(ctx)
    },
  },
  {
    id: 'telemetry',
    configSchema: TELEMETRY_CONFIG_SCHEMA,
    mount: (ctx, input, config) => {
      input.state.telemetry = rowEnabled(config, input.options.telemetry === true)
        ? attachTelemetry(ctx, { home: input.home })
        : undefined
    },
  },
  {
    id: 'system-prompt',
    configSchema: SYSTEM_PROMPT_CONFIG_SCHEMA,
    mount: (ctx, input, config) => {
      const systemText = rowText(config, input.options.systemPrompt)
        ?? DEFAULT_SYSTEM_PROMPT
      ctx.context.registerSection({
        name: 'harness',
        order: 0,
        text: systemText,
      })
    },
  },
  {
    id: 'project-instructions',
    configSchema: ENABLED_CONFIG_SCHEMA,
    mount: async (ctx, input, config) => {
      if (!rowEnabled(config, input.options.instructions)) return
      const files = await loadInstructions(input.cwd)
      const text = formatInstructions(files)
      if (text.length > 0) {
        ctx.context.registerSection({ name: 'project-instructions', order: 10, text })
      }
    },
  },
  {
    id: 'plugins',
    configSchema: ENABLED_CONFIG_SCHEMA,
    mount: async (ctx, input, config) => {
      if (!rowEnabled(config, input.options.plugins)) {
        input.state.plugins = []
        return
      }
      // 先提供只读视图服务，插件加载时才能注册自己的 record 视图。
      new RecordViews(ctx)
      input.state.plugins = await new PluginHost(ctx, { home: input.home }).load()
    },
  },
  {
    id: 'compaction',
    // 行自己的缺省配置来自压缩包导出的那一个常量：profile 的缺省行镜像同一个
    // 常量，只用于展示与 `rows[]` 文档，真正挂进服务的是这一份。`compose` 的
    // config 整行替换，所以只写 `contextWindow` 的部署会失去这条预算缺省——那时
    // 按窗口公式走。
    config: Object.freeze({ historyBudgetTokens: DEFAULT_HISTORY_BUDGET_TOKENS }),
    configSchema: COMPACTION_CONFIG_SCHEMA,
    mount: (ctx, _input, config) => {
      const compaction = new Compaction(ctx, config as CompactionConfig | undefined, {
        deriveEntries: deriveMessageEntries,
        renderMessage: toLlmMessage,
      })
      // 自动路径只有两个入口，都在一步真正组装请求之前：
      // - `loop/before-step`：按 token 预算判断压力，必要时写检查点；
      // - `loop/context-overflow`：溢出时再救一次，返回 true 表示已释放空间，
      //   loop 才会重建请求重试。
      ctx.on('loop/before-step', async (payload) => {
        await compaction.compact(payload.record, {
          trigger: 'pressure',
          route: payload.route,
          ...(payload.controls === undefined ? {} : { controls: payload.controls }),
          turn: payload.turn,
          step: payload.step,
          signal: payload.signal,
        })
      })
      ctx.on('loop/context-overflow', async (payload) => {
        const outcome = await compaction.compact(payload.record, {
          trigger: 'overflow',
          route: payload.route,
          ...(payload.controls === undefined ? {} : { controls: payload.controls }),
          turn: payload.turn,
          step: payload.step,
          signal: payload.signal,
        })
        // 两种结果都算「已经释放空间」：写了检查点；或者只修剪了大 tool 结果、
        // 压力已回落到阈值以下（服务因此不再付费摘要）。其余结果返回 false，让
        // loop 走稳定文本收尾。
        return outcome.outcome === 'applied'
          || (outcome.outcome === 'nothing' && outcome.reason === 'pruned-enough')
      })
    },
  },
])

/**
 * session 行：开会话、建 agent 之后才能挂的宿主集成。
 *
 * 顺序沿用拆分前的尾巴：标题 → feedback → schedule → goal。
 */
export const sessionRows: readonly RowMount<SessionComposeInput>[] = Object.freeze([
  {
    id: 'session-title',
    mount: async (ctx, input) => {
      const persistence = ctx.sessionPersistence
      if (input.options.title !== undefined) {
        await persistence.setTitle(input.opened.sessionId, input.options.title)
        return
      }
      return watchAutoTitle(ctx, {
        home: input.home,
        record: input.opened.record,
        persistence,
        // 旁路写入的失败要有去处：写到 stderr，宿主与 CLI 都看得到。
        onError: (error) => {
          process.stderr.write(
            `session title: ${input.opened.sessionId}: ${error instanceof Error ? error.message : String(error)}\n`,
          )
        },
      })
    },
  },
  {
    id: 'feedback',
    configSchema: ENABLED_CONFIG_SCHEMA,
    mount: (ctx, input, config) => rowEnabled(config, input.options.feedback)
      ? mountFeedbackTool(ctx, { home: input.home, sessionId: input.opened.sessionId })
      : undefined,
  },
  {
    id: 'schedule',
    configSchema: ENABLED_CONFIG_SCHEMA,
    mount: (ctx, input, config) => rowEnabled(config, input.options.schedule)
      ? mountScheduleTools(ctx, { agent: input.agent })
      : undefined,
  },
  {
    id: 'goal',
    configSchema: ENABLED_CONFIG_SCHEMA,
    mount: (ctx, input, config) => rowEnabled(config, input.options.goal)
      ? mountGoalTools(ctx, { home: input.home })
      : undefined,
  },
])

/**
 * 供 profile 的 `loadBundles()` 使用：host 行与会话后行作为独立 bundle 的声明。
 *
 * 两批行都要导出：只给 `rows` 会让 `sessionRows` 在 profile 组装时丢失。
 */
export const profileBundle: ProfileBundle<BaseComposeInput, SessionComposeInput> = Object.freeze({
  id: '@new-harness/bundle-host',
  rows,
  sessionRows,
})
