/**
 * 基础组装：把 agent、loop、context、tools、llm、record、持久化、文件工具
 * 装进一个 context，并创建一个可对话的 agent。
 *
 * LLM 侧按描述符挂载 deepseek、anthropic 与 openai 兼容三个 provider，再读
 * `<home>/llm.json` 覆盖 baseURL、密钥环境变量名与模型元数据；配置诊断放在
 * `Harness.llmWarnings` 里，不阻止启动。
 *
 * CLI 与将来的 Web 入口都只调用这里，不直接 import 各个 core 包；换入口时
 * 组装逻辑不重复。
 *
 * @module @new-harness/base
 */

import { join } from 'node:path'
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import type { AgentHandle } from '@new-harness/agent'
import ContextRegistry from '@new-harness/context'
import { resolveHarnessHome } from '@new-harness/home-paths'
import LlmRegistry from '@new-harness/llm'
import type { LlmMessage, ModelRoute, ProviderFactory } from '@new-harness/llm'
import { registerProviders } from './providers.ts'
import type { ProviderMountOptions } from './providers.ts'
import AgentLoop from '@new-harness/loop'
import RecordStore from '@new-harness/record'
import type { Record } from '@new-harness/record'
import SessionPersistence, { readSessionMeta } from '@new-harness/session-persistence-jsonl'
import { LocalFsProvider } from '@new-harness/fs-local'
import { FsObservationPolicy } from '@new-harness/fs-observation'
import { LocalSubprocessProvider } from '@new-harness/subprocess-local'
import { WindowsLowSubprocessProvider } from '@new-harness/subprocess-windows-low'
import { mountFsTools } from '@new-harness/tool-fs'
import { LocalShellProvider } from '@new-harness/shell-local'
import { LocalSandboxProvider } from '@new-harness/sandbox-local'
import { WindowsLowSandboxProvider } from '@new-harness/sandbox-windows-low'
import { mountShellTool } from '@new-harness/tool-shell'
import { mountSearchTools } from '@new-harness/tool-search'
import { mountGitTools } from '@new-harness/tool-git'
import { mountJobTools } from '@new-harness/jobs'
import { mountAskUserTool } from '@new-harness/tool-ask-user'
import { mountTodoTools } from '@new-harness/tool-todo'
import { ScopedTools } from '@new-harness/tools'
import { ScopeRegistry, scopeOf } from '@new-harness/scope'
import AgentRelationRegistry from '@new-harness/agent-relation'
import { SubagentRuntime } from '@new-harness/subagent'
import { SubagentDelegateTool } from '@new-harness/tool-subagent'
import { LocalSubagentProvider } from '@new-harness/subagent-local'
import { TeamTools } from '@new-harness/tool-team'
import { formatInstructions, loadInstructions } from '@new-harness/agent-instructions'
import { mountEnvironmentContext } from '@new-harness/environment-context'
import { watchAutoTitle } from '@new-harness/session-title'
import { mountFeedbackTool } from '@new-harness/feedback'
import { mountScheduleTools } from '@new-harness/schedule'
import { mountGoalTools } from '@new-harness/goal'
import { mountLspTools } from '@new-harness/lsp'
import { mountSessionTools } from '@new-harness/tool-session'
import { mountMemoryTools } from '@new-harness/memory'
import { PluginHost } from '@new-harness/plugin'
import type { PluginInfo } from '@new-harness/plugin'
import { attachTelemetry } from '@new-harness/telemetry'
import type { Telemetry } from '@new-harness/telemetry'
import { loadSkills, mountSkillTools } from '@new-harness/skill'
import { getPreset } from '@new-harness/preset'
import { readOnlyToolPolicy } from '@new-harness/tool-policy'
import { PolicyApprovalProvider } from '@new-harness/approval-policy'
import { mountMcpTools } from '@new-harness/mcp'
import type { AskUser } from '@new-harness/tool-ask-user'
import { mountWebTools } from '@new-harness/tool-web'
import type { WebSearch } from '@new-harness/tool-web'
import { compactMessages } from '@new-harness/compaction-basic'
import { createSummarizingCompactor } from '@new-harness/compaction-summary'
import type { ShellApprover } from '@new-harness/tool-shell'
import ToolRegistry from '@new-harness/tools'
import type { ToolGuard } from '@new-harness/tools'

/** 默认模型路由。 */
export const DEFAULT_ROUTE: ModelRoute = Object.freeze({
  provider: 'deepseek',
  model: 'deepseek-chat',
})

/** 默认 system prompt。 */
const DEFAULT_SYSTEM_PROMPT = [
  'You are a coding agent running inside new-harness.',
  'Use the provided tools to inspect and edit files.',
  'Keep answers short; show what you changed and any command output that matters.',
].join(' ')

/** {@link createHarness} 的选项。 */
export interface HarnessOptions {
  /** 工作目录；文件工具限制在这里。缺省为进程 cwd。 */
  readonly cwd?: string
  /** harness home；缺省按 HARNESS_HOME 或 `<cwd>/.harness`。 */
  readonly home?: string
  /** 模型路由；缺省 `deepseek/deepseek-chat`。 */
  readonly route?: ModelRoute
  /** OpenAI 兼容 API key；缺省读 `OPENAI_API_KEY`。 */
  readonly openaiApiKey?: string
  /** OpenAI 兼容 base URL；缺省读 `OPENAI_BASE_URL` 或官方地址。 */
  readonly openaiBaseUrl?: string
  /** Anthropic API key；缺省读 `ANTHROPIC_API_KEY`。 */
  readonly anthropicApiKey?: string
  /** DeepSeek API key；缺省读 `DEEPSEEK_API_KEY`。 */
  readonly apiKey?: string
  /** 指定会话 id；存在时恢复，不存在时新建。 */
  readonly sessionId?: string
  /** 为真时优先恢复最近会话。 */
  readonly resume?: boolean
  /** 覆盖默认 system prompt。 */
  readonly systemPrompt?: string
  /** 可选的会话显示标题。 */
  readonly title?: string
  /** 历史压缩方式；默认 `basic`（纯裁剪），`summary` 会调用模型摘要。 */
  readonly compaction?: 'basic' | 'summary'
  /** 历史压缩的字符预算；缺省 24_000。 */
  readonly maxHistoryChars?: number
  /** 可选的 preset 名；提供时替换默认 system prompt。 */
  readonly preset?: string
  /** 是否注入时间/目录/平台等环境信息；默认 true。 */
  readonly environment?: boolean
  /** 是否加载 `<home>/plugins/*.mjs`；默认 true。 */
  readonly plugins?: boolean
  /** 是否注册 memory_add/memory_search/memory_list；默认 true。 */
  readonly memory?: boolean
  /** 是否注册 session_search/session_list；默认 true。 */
  readonly sessionTools?: boolean
  /** sandbox 实现：true/本地策略、windows-low 低完整性；false 关闭。 */
  readonly sandbox?: boolean | 'windows-low'
  /** 本地 sandbox 拒绝的命令子串。 */
  readonly sandboxDeny?: readonly string[]
  /** 是否从 `<home>/lsp.json` 启动语言服务器；默认 true。 */
  readonly lsp?: boolean
  /** 是否注册目标工具；默认 true。 */
  readonly goal?: boolean
  /** 是否启用 subagent 与 delegate 工具；默认 true。 */
  readonly subagents?: boolean
  /** 是否启用 team/workflow 工具；默认 true。 */
  readonly team?: boolean
  /** provider 在首个流事件前的重试次数；默认 0。 */
  readonly retries?: number
  /** 是否写本地 telemetry；默认 false。 */
  readonly telemetry?: boolean
  /** 是否注册定时提醒工具；默认 true。 */
  readonly schedule?: boolean
  /** 是否注册 feedback 工具；默认 true。 */
  readonly feedback?: boolean
  /** 可选的工具执行前守卫（只读模式等）。 */
  readonly guard?: ToolGuard
  /** 是否启动 <home>/mcp.json 里的 MCP 服务器；默认 true。 */
  readonly mcp?: boolean
  /** 是否加载 <home>/skills；默认 true。 */
  readonly skills?: boolean
  /** 是否读取 AGENTS.md；默认 true。 */
  readonly instructions?: boolean
  /** 可选的用户提问实现；没有时不注册 ask_user。 */
  readonly ask?: AskUser
  /** 可选的 web 搜索后端；没有时不注册 web_search。 */
  readonly search?: WebSearch
  /** shell 命令的审批函数；缺省直接放行。 */
  readonly approve?: ShellApprover
  /** 测试或自定义后端用：替换 provider 工厂。 */
  readonly llmFactory?: ProviderFactory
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
   * provider 配置的加载与 apply 诊断。
   *
   * 每条都带文件名与字段路径（例如
   * `llm.json: providers.openai.models[0].id must be a non-empty string`）；
   * 配置文件缺失时为空数组，配置坏掉时 harness 仍可用。
   */
  readonly llmWarnings: readonly string[]
  /** 本地遥测句柄；未启用时省略。 */
  readonly telemetry?: Telemetry
  /** 插件加载结果。 */
  readonly plugins: readonly PluginInfo[]
  /** 释放 agent、flush 持久化并销毁 context。 */
  dispose(): Promise<void>
}

/**
 * 组装并启动一个 harness。
 * @param options - 目录、模型、会话与 prompt 选项。
 * @returns 装好的 harness。
 */
export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const cwd = options.cwd ?? process.cwd()
  const home = options.home ?? resolveHarnessHome(process.env, cwd)
  const ctx = new Context()

  await ctx.use(RecordStore)
  await ctx.use(LlmRegistry)
  await ctx.use(ContextRegistry)
  await ctx.use(ToolRegistry)
  new ScopeRegistry(ctx)
  new AgentRelationRegistry(ctx)
  const harnessScope = ctx.scopes.root()
  const persistence = new SessionPersistence(ctx, { home })
  const requestedSession = options.sessionId
    ?? (options.resume === true ? await persistence.latest() : undefined)
  const resumedMeta = requestedSession === undefined
    ? undefined
    : await readSessionMeta(home, requestedSession)
  const presetName = options.preset ?? resumedMeta?.preset
  const preset = presetName === undefined ? undefined : await getPreset(home, presetName)
  const route = options.route ?? (preset?.provider !== undefined || preset?.model !== undefined
    ? {
      provider: preset.provider ?? DEFAULT_ROUTE.provider,
      model: preset.model ?? DEFAULT_ROUTE.model,
    }
    : DEFAULT_ROUTE)
  if (preset?.approval !== undefined) {
    new PolicyApprovalProvider(ctx, {
      ...(preset.approval.allow === undefined
        ? {}
        : { allow: preset.approval.allow.map((pattern) => new RegExp(pattern)) }),
      ...(preset.approval.deny === undefined
        ? {}
        : { deny: preset.approval.deny.map((pattern) => new RegExp(pattern)) }),
      fallback: 'ask',
      ...(options.approve === undefined ? {} : { ask: options.approve }),
    })
  } else if (options.approve !== undefined) {
    new PolicyApprovalProvider(ctx, { fallback: 'ask', ask: options.approve })
  }
  if (options.guard !== undefined) ctx.tools.use(options.guard)
  if (preset?.readOnly === true) ctx.tools.use(readOnlyToolPolicy())
  const unmountEnvironment = options.environment === false
    ? () => {}
    : mountEnvironmentContext(ctx, { cwd })
  await ctx.use(AgentRegistry)
  await ctx.use(AgentLoop)
  if (options.subagents !== false) {
    const subagents = new SubagentRuntime(ctx)
    subagents.registerProvider(new LocalSubagentProvider(ctx, {
      route,
      home,
      root: cwd,
      ...(preset?.maxSteps === undefined ? {} : { maxSteps: preset.maxSteps }),
    }))
    new SubagentDelegateTool(ctx)
    if (options.team !== false) new TeamTools(ctx)
  }

  const providerOptions: ProviderMountOptions = {
    home,
    ...(options.llmFactory === undefined ? {} : { llmFactory: options.llmFactory }),
    ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
    ...(options.anthropicApiKey === undefined ? {} : { anthropicApiKey: options.anthropicApiKey }),
    ...(options.openaiBaseUrl === undefined ? {} : { openaiBaseUrl: options.openaiBaseUrl }),
    ...(options.openaiApiKey === undefined ? {} : { openaiApiKey: options.openaiApiKey }),
    ...(options.retries === undefined ? {} : { retries: options.retries }),
  }
  const providerMount = await registerProviders(ctx, route, providerOptions)

  const telemetry = options.telemetry === true ? attachTelemetry(ctx, { home }) : undefined
  const systemText = preset?.content ?? options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT
  ctx.context.registerSection({
    name: 'harness',
    order: 0,
    text: systemText,
  })
  if (options.instructions !== false) {
    const files = await loadInstructions(cwd)
    const text = formatInstructions(files)
    if (text.length > 0) {
      ctx.context.registerSection({ name: 'project-instructions', order: 10, text })
    }
  }
  new LocalFsProvider(ctx, { root: cwd })
  new FsObservationPolicy(ctx)
  if (options.sandbox === 'windows-low') {
    new WindowsLowSubprocessProvider(ctx, { root: cwd })
  } else {
    new LocalSubprocessProvider(ctx)
  }
  const unmountFs = mountFsTools(ctx, { cwd })
  const unmountSearch = mountSearchTools(ctx, { cwd })
  const unmountGit = mountGitTools(ctx, { cwd })
  const unmountJobs = mountJobTools(ctx, { cwd })
  const unmountTodo = mountTodoTools(ctx)
  const unmountAsk = options.ask === undefined ? () => {} : mountAskUserTool(ctx, { ask: options.ask })
  const skills = options.skills === false ? [] : await loadSkills(join(home, 'skills'))
  const unmountSkills = mountSkillTools(ctx, skills)
  const unmountMcp = options.mcp === false ? () => {} : await mountMcpTools(ctx, home)
  const unmountLsp = options.lsp === false ? () => {} : await mountLspTools(ctx, { home, cwd })
  const unmountSessionTools = options.sessionTools === false ? () => {} : mountSessionTools(ctx, { home })
  const unmountMemory = options.memory === false ? () => {} : mountMemoryTools(ctx, { home })
  const plugins = options.plugins === false ? [] : await new PluginHost(ctx, { home }).load()
  const unmountWeb = mountWebTools(ctx, {
    ...(options.search === undefined ? {} : { search: options.search }),
  })
  if (options.sandbox === 'windows-low') {
    new WindowsLowSandboxProvider(ctx, { root: cwd, labelRoot: true })
  } else if (options.sandbox !== false) {
    new LocalSandboxProvider(ctx, {
      root: cwd,
      ...((options.sandboxDeny ?? preset?.sandboxDeny) === undefined ? {} : { deny: options.sandboxDeny ?? preset?.sandboxDeny }),
    })
  }
  new LocalShellProvider(ctx, { cwd })
  const unmountShell = mountShellTool(ctx, { cwd })

  const opened = await persistence.open(requestedSession)
  if (opened.created) {
    await persistence.updateMeta(opened.sessionId, {
      provider: route.provider,
      model: route.model,
      ...(preset?.name === undefined ? {} : { preset: preset.name }),
    })
  }
  if (options.title !== undefined) await persistence.setTitle(opened.sessionId, options.title)
  const unmountTitle = options.title === undefined
    ? watchAutoTitle(ctx, { home, record: opened.record, persistence })
    : () => {}
  const maxHistoryChars = options.maxHistoryChars ?? 24_000
  const compact = options.compaction === 'summary'
    ? createSummarizingCompactor({ llm: ctx.llm, route, maxChars: maxHistoryChars })
    : (messages: readonly LlmMessage[]) => compactMessages(messages, { maxChars: maxHistoryChars })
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
      route,
      compact,
      ...(preset?.maxSteps === undefined ? {} : { maxSteps: preset.maxSteps }),
    },
  })
  const agentScope = scopeOf(agent.agent.ctx)
  if (agentScope !== undefined) ctx.scopes.adopt(agentScope)
  ;(agent.agent as typeof agent.agent & { sessionId?: string }).sessionId = opened.sessionId
  const unmountFeedback = options.feedback === false
    ? () => {}
    : mountFeedbackTool(ctx, { home, sessionId: opened.sessionId })
  const unmountSchedule = options.schedule === false
    ? () => {}
    : mountScheduleTools(ctx, { agent })
  const unmountGoal = options.goal === false ? () => {} : mountGoalTools(ctx, { home })

  let disposed = false
  return {
    ctx,
    agent,
    record: opened.record,
    sessionId: opened.sessionId,
    home,
    llmWarnings: providerMount.warnings,
    ...(telemetry === undefined ? {} : { telemetry }),
    plugins,
    dispose: async (): Promise<void> => {
      if (disposed) return
      disposed = true
      unmountFs()
      unmountSearch()
      unmountGit()
      unmountJobs()
      unmountFeedback()
      unmountSchedule()
      unmountGoal()
      unmountTodo()
      unmountAsk()
      unmountSkills()
      unmountMcp()
      unmountLsp()
      unmountSessionTools()
      unmountMemory()
      unmountEnvironment()
      unmountTitle()
      unmountShell()
      unmountWeb()
      await agent.dispose()
      await persistence.flush()
      await ctx.fiber.dispose()
    },
  }
}


