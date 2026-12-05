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
 * 压缩是“值”不是挂载：`compaction` 行把算好的函数放进 `state.compact`，入口在
 * 建 agent 时作为 driver 的 `compact` 传下去。
 *
 * @module @new-harness/bundle-host
 */

import type { BaseComposeInput, SessionComposeInput } from '@new-harness/bundle-core'
import { compactMessages } from '@new-harness/compaction-basic'
import { createSummarizingCompactor } from '@new-harness/compaction-summary'
import { formatInstructions, loadInstructions } from '@new-harness/agent-instructions'
import { mountEnvironmentContext } from '@new-harness/environment-context'
import { mountFeedbackTool } from '@new-harness/feedback'
import { mountGoalTools } from '@new-harness/goal'
import { PluginHost } from '@new-harness/plugin'
import type { ProfileBundle, RowMount } from '@new-harness/profile'
import { mountScheduleTools } from '@new-harness/schedule'
import { watchAutoTitle } from '@new-harness/session-title'
import { SubagentRuntime } from '@new-harness/subagent'
import { LocalSubagentProvider } from '@new-harness/subagent-local'
import { attachTelemetry } from '@new-harness/telemetry'
import { SubagentDelegateTool } from '@new-harness/tool-subagent'
import { TeamTools } from '@new-harness/tool-team'

/** 默认 system prompt；preset 与显式选项都缺席时使用。 */
const DEFAULT_SYSTEM_PROMPT = [
  'You are a coding agent running inside new-harness.',
  'Use the provided tools to inspect and edit files.',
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

/** `compaction` 行的 config schema；与 `profile` 能力行的同名配置同形。 */
const COMPACTION_CONFIG_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    strategy: Object.freeze({ enum: Object.freeze(['basic', 'summary']) }),
    maxHistoryChars: Object.freeze({ type: 'integer', minimum: 0 }),
  }),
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
 * 读 `compaction` 行的策略：行 config 优先，没写时回落到入口选项。
 * @param config - 行配置里的 `strategy`。
 * @param fallback - 入口选项的 `compaction`。
 * @returns `'basic'` / `'summary'`；都没指定时为 undefined（驱动用缺省）。
 */
function rowStrategy(
  config: Readonly<Record<string, unknown>> | undefined,
  fallback: 'basic' | 'summary' | undefined,
): 'basic' | 'summary' | undefined {
  const strategy = config?.strategy
  return strategy === 'basic' || strategy === 'summary' ? strategy : fallback
}

/**
 * 读 `compaction` 行的字符预算：行 config 优先，没写时回落到入口选项。
 * @param config - 行配置里的 `maxHistoryChars`。
 * @param fallback - 入口选项的 `maxHistoryChars`。
 * @returns 非负整数预算；都没指定时为缺省 24_000。
 */
function rowBudget(
  config: Readonly<Record<string, unknown>> | undefined,
  fallback: number | undefined,
): number {
  const budget = config?.maxHistoryChars
  if (typeof budget === 'number' && Number.isInteger(budget) && budget >= 0) return budget
  return fallback ?? 24_000
}

/**
 * host 行：不依赖已打开会话的宿主集成。
 *
 * 这些行可以读 `state.route` / `state.preset`（core 的 `session` 行产出），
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
        ...(input.state.preset?.maxSteps === undefined ? {} : { maxSteps: input.state.preset.maxSteps }),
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
      const systemText = input.state.preset?.content
        ?? rowText(config, input.options.systemPrompt)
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
      input.state.plugins = rowEnabled(config, input.options.plugins)
        ? await new PluginHost(ctx, { home: input.home }).load()
        : []
    },
  },
  {
    id: 'compaction',
    configSchema: COMPACTION_CONFIG_SCHEMA,
    mount: (ctx, input, config) => {
      const maxHistoryChars = rowBudget(config, input.options.maxHistoryChars)
      input.state.compact = rowStrategy(config, input.options.compaction) === 'summary'
        ? createSummarizingCompactor({
          llm: ctx.llm,
          route: input.state.route,
          maxChars: maxHistoryChars,
        })
        : (messages) => compactMessages(messages, { maxChars: maxHistoryChars })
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
      return watchAutoTitle(ctx, { home: input.home, record: input.opened.record, persistence })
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
