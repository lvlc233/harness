/**
 * core 行：核心服务、注册表、持久化与 provider 装配。
 *
 * 行顺序等价于拆分前 `@new-harness/base` 单函数里的挂载顺序：
 * records → llm → context → tools → scope → agent-relation → session-persistence
 * → attachments → session → approval → tool-policy → agent → agent-loop →
 * planning → llm-providers。
 * 拆分前 provider 排在 subagents 之后，subagents 现在归 host 包；provider 只往
 * `ctx.llm` 里放工厂，先于 host 行挂载不影响任何行为。`planning` 排在 context
 * 与 tools 之后：它要注册策略段、声明 `exit_plan`，并在会话打开后被
 * `createHarness()` 接上。
 *
 * 这些行不产生工具，也不读宿主文件之外的东西：provider 配置读 `<home>/llm.json`
 * 并把诊断写进 `state.llmWarnings`，会话元数据读 `<home>/sessions/` 解析出路由，
 * 图片附件落在 `<home>/attachments/`。`session` 行把要打开的会话
 * id 留在 `state.requestedSession`，真正的 `open()` 由入口在组装完成后调用。
 *
 * @module @new-harness/bundle-core
 */

import AgentRegistry from '@new-harness/agent'
import AgentRelationRegistry from '@new-harness/agent-relation'
import { PolicyApprovalProvider } from '@new-harness/approval-policy'
import { LocalAttachmentService } from '@new-harness/attachment-local'
import ContextRegistry from '@new-harness/context'
import LlmRegistry from '@new-harness/llm'
import type { ModelRoute } from '@new-harness/llm'
import AgentLoop from '@new-harness/loop'
import { DEFAULT_MODE_ID, loadMode } from '@new-harness/mode'
import type { ProfileBundle, RowMount } from '@new-harness/profile'
import RecordStore from '@new-harness/record'
import { ScopeRegistry } from '@new-harness/scope'
import { normalizeSessionBudget } from '@new-harness/session-persistence'
import SessionPersistence, { readSessionMeta } from '@new-harness/session-persistence-jsonl'
import ToolRegistry from '@new-harness/tools'
import { registerProviders } from './providers.ts'
import type { ProviderMountOptions } from './providers.ts'
import { PlanningService } from './planning.ts'
import type { BaseComposeInput } from './types.ts'

export * from './types.ts'
export { PLAN_POLICY_SECTION, PlanningService } from './planning.ts'
export type { PlanningOptions } from './planning.ts'
export { applyProviderConfigs, registerProviders } from './providers.ts'
export type { ProviderMountOptions, ProviderMountResult, ProviderOptions } from './providers.ts'
export { loadProviderConfig } from './llm-config.ts'
export type { LoadedProviderConfig, ProviderFallback, ProviderLimits } from './llm-config.ts'

/** 默认模型路由。 */
export const DEFAULT_ROUTE: ModelRoute = Object.freeze({
  provider: 'deepseek',
  model: 'deepseek-chat',
})

/**
 * core 行：服务、注册表、持久化、会话解析与 provider。
 *
 * 挂载顺序就是依赖顺序；`session` 行读 `ctx.sessionPersistence`，所以
 * `session-persistence` 必须排在它前面。
 */
export const rows: readonly RowMount<BaseComposeInput>[] = Object.freeze([
  {
    id: 'records',
    mount: async (ctx) => {
      await ctx.use(RecordStore)
    },
  },
  {
    id: 'llm',
    mount: async (ctx) => {
      await ctx.use(LlmRegistry)
    },
  },
  {
    id: 'context',
    mount: async (ctx) => {
      await ctx.use(ContextRegistry)
    },
  },
  {
    id: 'tools',
    mount: async (ctx) => {
      await ctx.use(ToolRegistry)
    },
  },
  {
    id: 'scope',
    mount: (ctx) => {
      new ScopeRegistry(ctx)
    },
  },
  {
    id: 'agent-relation',
    mount: (ctx) => {
      new AgentRelationRegistry(ctx)
    },
  },
  {
    id: 'session-persistence',
    mount: (ctx, input) => {
      new SessionPersistence(ctx, { home: input.home })
    },
  },
  {
    id: 'attachments',
    mount: (ctx, input) => {
      // 附件按 home 隔离，落在 <home>/attachments/<sha256>.<ext>（图片与文件同一套存储）。
      new LocalAttachmentService(ctx, { home: input.home })
    },
  },
  {
    id: 'session',
    mount: async (ctx, input) => {
      const persistence = ctx.sessionPersistence
      const requestedSession = input.options.sessionId
        ?? (input.options.resume === true ? await persistence.latest() : undefined)
      const resumedMeta = requestedSession === undefined
        ? undefined
        : await readSessionMeta(input.home, requestedSession)
      // 会话头的 `plan` 只接受布尔值：坏值直接报错，不按 false 猜（会话头格式本来
      // 就是恢复的输入，猜错会让计划静默丢失）。
      if (resumedMeta !== undefined && resumedMeta.plan !== undefined && typeof resumedMeta.plan !== 'boolean') {
        throw new Error(`session "${requestedSession}" header field "plan" must be a boolean`)
      }
      // 会话头里的预算同样按恢复输入校验：坏形状直接报错，不静默当成没预算。
      const resumedBudget = resumedMeta?.budget === undefined
        ? undefined
        : normalizeSessionBudget(resumedMeta.budget)
      // 会话头里记着上一次的模型选择：恢复时它是比 profile 更具体的一层；
      // 入口或配置面显式解析出 route 时仍以显式 route 为准（那是本次运行的
      // 意图），此时不把旧选择带进 selection。字段按恢复输入校验：坏值直接
      // 报错，不让一个非字符串 provider 走到调用期才炸。
      for (const field of ['provider', 'model', 'reasoningEffort'] as const) {
        const value = resumedMeta?.[field]
        if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
          throw new Error(`session "${requestedSession}" header field "${field}" must be a non-empty string`)
        }
      }
      const resumedModel = resumedMeta?.provider !== undefined && resumedMeta.model !== undefined
        ? {
          provider: resumedMeta.provider,
          model: resumedMeta.model,
          ...(resumedMeta.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: resumedMeta.reasoningEffort }),
        }
        : undefined
      // 会话头里的模式同样按恢复输入校验：坏形状直接报错，不静默回落到缺省。
      if (resumedMeta?.mode !== undefined && (typeof resumedMeta.mode !== 'string' || resumedMeta.mode.trim() === '')) {
        throw new Error(`session "${requestedSession}" header field "mode" must be a non-empty string`)
      }
      // 模式来源：入口显式 > 会话头恢复 > 新建会话缺省 react。当前格式建会话时
      // 必写 mode，所以恢复一个已存在的会话却没有 mode 只能是坏头/旧格式，直接
      // 报错，不把 react 冒充成它的模式。
      if (
        input.options.resume === true
        && input.options.mode === undefined
        && requestedSession !== undefined
        && resumedMeta?.mode === undefined
      ) {
        throw new Error(
          `session "${requestedSession}" header has no mode; cannot resume a session without a recorded mode`,
        )
      }
      const modeId = input.options.mode ?? resumedMeta?.mode ?? DEFAULT_MODE_ID
      const mode = await loadMode(input.home, modeId)
      const route = input.options.route
        ?? (resumedModel === undefined
          ? DEFAULT_ROUTE
          : { provider: resumedModel.provider, model: resumedModel.model })
      input.state.requestedSession = requestedSession
      input.state.route = route
      input.state.mode = mode
      // 计划是会话级状态：只有会话头明确写过 true/false 时才恢复；没有字段
      // 表示从未切换过，由模式的 policies.planning 决定初始值（见 base）。
      if (resumedMeta?.plan !== undefined) input.state.planning = resumedMeta.plan === true
      // 预算也是会话级状态；入口显式预算由 createHarness 覆盖并写回会话头。
      if (resumedBudget !== undefined) input.state.budget = resumedBudget
      if (input.options.route === undefined && resumedModel !== undefined) {
        input.state.sessionModel = resumedModel
      }
    },
  },
  {
    id: 'approval',
    mount: (ctx, input) => {
      if (input.options.approve !== undefined) {
        new PolicyApprovalProvider(ctx, { fallback: 'ask', ask: input.options.approve })
      }
    },
  },
  {
    id: 'tool-policy',
    mount: (ctx, input) => {
      if (input.options.guard !== undefined) ctx.tools.use(input.options.guard)
    },
  },
  {
    id: 'agent',
    mount: async (ctx) => {
      await ctx.use(AgentRegistry)
    },
  },
  {
    id: 'agent-loop',
    mount: async (ctx) => {
      await ctx.use(AgentLoop)
    },
  },
  {
    id: 'planning',
    mount: (ctx, input) => new PlanningService(ctx, {
      ...(input.options.reviewPlan === undefined ? {} : { reviewPlan: input.options.reviewPlan }),
    }),
  },
  {
    id: 'llm-providers',
    mount: async (ctx, input) => {
      const providerOptions: ProviderMountOptions = {
        home: input.home,
        ...(input.options.llmFactory === undefined ? {} : { llmFactory: input.options.llmFactory }),
        ...(input.options.apiKey === undefined ? {} : { apiKey: input.options.apiKey }),
        ...(input.options.anthropicApiKey === undefined ? {} : { anthropicApiKey: input.options.anthropicApiKey }),
        ...(input.options.openaiBaseUrl === undefined ? {} : { openaiBaseUrl: input.options.openaiBaseUrl }),
        ...(input.options.openaiApiKey === undefined ? {} : { openaiApiKey: input.options.openaiApiKey }),
        ...(input.options.retries === undefined ? {} : { retries: input.options.retries }),
      }
      const mounted = await registerProviders(ctx, input.state.route, providerOptions)
      input.state.llmWarnings = mounted.warnings
    },
  },
])

/** 供 profile 的 `loadBundles()` 使用：core 行作为独立 bundle 的声明。 */
export const profileBundle: ProfileBundle<BaseComposeInput> = Object.freeze({
  id: '@new-harness/bundle-core',
  rows,
})
