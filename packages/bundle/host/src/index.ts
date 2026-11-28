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

/**
 * host 行：不依赖已打开会话的宿主集成。
 *
 * 这些行可以读 `state.route` / `state.preset`（core 的 `session` 行产出），
 * 但不能读 `opened` 或 `agent`——那是 {@link sessionRows} 的输入。
 */
export const rows: readonly RowMount<BaseComposeInput>[] = Object.freeze([
  {
    id: 'environment',
    mount: (ctx, input) => input.options.environment === false
      ? undefined
      : mountEnvironmentContext(ctx, { cwd: input.cwd }),
  },
  {
    id: 'subagents',
    mount: (ctx, input) => {
      if (input.options.subagents === false) {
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
    mount: (ctx, input) => {
      if (input.state.subagents !== true || input.options.team === false) return
      new TeamTools(ctx)
    },
  },
  {
    id: 'telemetry',
    mount: (ctx, input) => {
      input.state.telemetry = input.options.telemetry === true ? attachTelemetry(ctx, { home: input.home }) : undefined
    },
  },
  {
    id: 'system-prompt',
    mount: (ctx, input) => {
      const systemText = input.state.preset?.content ?? input.options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT
      ctx.context.registerSection({
        name: 'harness',
        order: 0,
        text: systemText,
      })
    },
  },
  {
    id: 'project-instructions',
    mount: async (ctx, input) => {
      if (input.options.instructions === false) return
      const files = await loadInstructions(input.cwd)
      const text = formatInstructions(files)
      if (text.length > 0) {
        ctx.context.registerSection({ name: 'project-instructions', order: 10, text })
      }
    },
  },
  {
    id: 'plugins',
    mount: async (ctx, input) => {
      input.state.plugins = input.options.plugins === false
        ? []
        : await new PluginHost(ctx, { home: input.home }).load()
    },
  },
  {
    id: 'compaction',
    mount: (ctx, input) => {
      const maxHistoryChars = input.options.maxHistoryChars ?? 24_000
      input.state.compact = input.options.compaction === 'summary'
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
    mount: (ctx, input) => input.options.feedback === false
      ? undefined
      : mountFeedbackTool(ctx, { home: input.home, sessionId: input.opened.sessionId }),
  },
  {
    id: 'schedule',
    mount: (ctx, input) => input.options.schedule === false
      ? undefined
      : mountScheduleTools(ctx, { agent: input.agent }),
  },
  {
    id: 'goal',
    mount: (ctx, input) => input.options.goal === false
      ? undefined
      : mountGoalTools(ctx, { home: input.home }),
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
