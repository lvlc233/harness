/**
 * 三个行 bundle 共享的组装输入与行间状态。
 *
 * `BaseComposeInput` 是入口解析出的、所有行都能读的输入；`ComposeState` 是行
 * 之间传递的、边挂载边填出来的状态。两者分开是为了让“入口给了什么”和“哪一行
 * 产出了什么”在类型上就分得清。这里只有类型，没有运行时依赖，因此 bundle 之间
 * 不会因为共享输入形成运行时环。
 *
 * @module @new-harness/bundle-core/types
 */

import type { AgentHandle } from '@new-harness/agent'
import type { LlmCallControls, LlmMessage, ModelRoute, ProviderFactory } from '@new-harness/llm'
import type { ModelSelection } from '@new-harness/loop'
import type { AgentMode } from '@new-harness/mode'
import type { ToolGuard } from '@new-harness/tools'
import type { AskUser } from '@new-harness/tool-ask-user'
import type { ShellApprover } from '@new-harness/tool-shell'
import type { WebSearch } from '@new-harness/tool-web'
import type { PluginInfo } from '@new-harness/plugin'
import type { ResolvedProfile } from '@new-harness/profile'
import type { OpenedSession, SessionBudget } from '@new-harness/session-persistence'
import type { Telemetry } from '@new-harness/telemetry'

// 组装层（bundle/base、host-api、客户端）都用同一个选择形状，不另造一份。
export type { ModelSelection }

/** 一次计划评审请求：待评审的完整计划文本。 */
export interface PlanReviewRequest {
  /** 模型通过 `exit_plan` 交出的计划（markdown）。 */
  readonly plan: string
}

/** 一次计划评审的决定。 */
export interface PlanReviewDecision {
  /** 是否批准；批准即离开计划。 */
  readonly approved: boolean
  /** 拒绝时附带的修改意见；模型会在下一条消息里看到。 */
  readonly feedback?: string
}

/**
 * 计划评审通道：入口（CLI 的终端提问、Web 的审批弹层）提供的唯一人工出口。
 *
 * 没有这个通道时 `exit_plan` 一律失败关闭，不自动通过。
 */
export type PlanReviewer = (request: PlanReviewRequest) => Promise<PlanReviewDecision>

/** 历史压缩函数；同步裁剪与模型摘要两种实现都满足它。 */
export type HistoryCompactor = (
  messages: readonly LlmMessage[],
) => readonly LlmMessage[] | Promise<readonly LlmMessage[]>

/**
 * 行之间传递的组装状态。
 *
 * 字段由各行在 `mount()` 里填写；下游行只读。`route` 带默认值，其余在对应行
 * 之前保持缺省，读它的行必须排在写它的行之后。
 */
export interface ComposeState {
  /** 当前模型路由；`session` 行解析后覆盖，默认 `DEFAULT_ROUTE`。 */
  route: ModelRoute
  /**
   * 本次运行使用的 Agent 模式；`session` 行解析后写入。
   *
   * 来源优先级：入口显式 `mode` → 恢复会话头里持久化的 `mode` → 缺省 `react`。
   * 模式按 home 解析（`<home>/modes/<id>.md` 覆盖内置），未解析出来时
   * `createHarness()` 失败关闭。`modeSource` 说明用的是哪一层：恢复一个已存在
   * 的会话却落到 `default` 时，`createHarness()` 直接报错，不把缺 mode 的旧头
   * 当成 react。
   */
  mode?: AgentMode
  /** 模式来自哪一层：入口显式、会话头恢复，还是新建会话的缺省。 */
  modeSource?: 'entry' | 'header' | 'default'
  /**
   * 会话头恢复出来的模型选择（provider / 模型 / 推理力度）。
   *
   * 只在恢复一个已有会话、且入口/配置面没有显式解析出 route 时由 `session` 行
   * 填写；`createHarness` 用它建初始 `selection` 对象，供运行时切换原地更新。
   * 没有恢复出选择时为 undefined。
   */
  sessionModel?: ModelSelection
  /**
   * 会话头恢复出来的计划状态；`session` 行写入。
   *
   * 只在会话头带 `plan` 字段时出现（true 表示进入过计划，false 表示主动退出
   * 过）。缺省表示从未切换过，由模式的 `policies.planning` 决定初始状态。
   */
  planning?: boolean
  /**
   * 会话头恢复出来的 token 预算；`session` 行写入。
   *
   * 只在恢复一个设置过预算的会话时出现；入口显式预算由 `createHarness` 覆盖并
   * 写回会话头。
   */
  budget?: SessionBudget
  /** 要打开或恢复的会话 id；`resume` 且没有显式 id 时由 `session` 行填充。 */
  requestedSession?: string
  /** provider 配置加载与 apply 的诊断；`llm-providers` 行写入。 */
  llmWarnings: readonly string[]
  /** 本地遥测句柄；`telemetry` 行在启用时写入。 */
  telemetry?: Telemetry
  /** 插件加载结果；`plugins` 行写入，禁用时是空数组。 */
  plugins: readonly PluginInfo[]
  /**
   * subagent 运行时是否已挂上；`subagents` 行写入。
   *
   * `delegate` / `team` 行读它，这样 profile 用 compose 删掉 `subagents` 行时，
   * 依赖它的工具行也会自动退出，而不是挂上调用不到服务的工具。
   */
  subagents?: boolean
  /** 历史压缩函数；`compaction` 行写入。 */
  compact?: HistoryCompactor
}

/** 一次组装的输入：入口选项加解析后的目录，以及行间状态。 */
export interface BaseComposeInput {
  /** 原始入口选项，行按需读取自己的开关。 */
  readonly options: HarnessOptions
  /** 工作目录，已解析成绝对路径。 */
  readonly cwd: string
  /** harness home，已解析成绝对路径。 */
  readonly home: string
  /** 行之间传递的状态。 */
  readonly state: ComposeState
}

/**
 * 交给“开会话之后”那批行的输入。
 *
 * 会话标题、feedback、schedule 这些行要拿到已打开的会话或已创建的 agent，
 * 所以在 `createHarness` 开会话、建 agent 之后才挂载；单独的输入类型让这件事
 * 在类型上就成立，不需要在行里断言。
 */
export interface SessionComposeInput extends BaseComposeInput {
  /** 已打开（或恢复）的会话。 */
  readonly opened: OpenedSession
  /** 已经创建好的主 agent。 */
  readonly agent: AgentHandle
}

/** `createHarness` 的选项；行 bundle 与 base 共用同一份输入类型。 */
export interface HarnessOptions {
  /**
   * 已解析的 profile：决定加载哪些 bundle、如何覆盖行。
   *
   * 缺省时按 `core → tools → host` 组装，等价于切片 1 的硬编码顺序。显式给出
   * 时，`bundles` 决定包与会话后行，`compose` 决定行的删除、配置替换与重排。
   */
  readonly profile?: ResolvedProfile
  /**
   * Agent 模式 id；缺省按会话头恢复，再缺省 `react`。
   *
   * 模式从 `<home>/modes/<id>.md` 解析（同名文件覆盖内置模式），声明能力类型、
   * 组织方式与默认策略；具体 provider / 模型 / 工具名不写进模式。
   */
  readonly mode?: string
  /** 工作目录；文件工具限制在这里。缺省为进程 cwd。 */
  readonly cwd?: string
  /** harness home；缺省按 HARNESS_HOME 或 `<cwd>/.harness`。 */
  readonly home?: string
  /** 模型路由；缺省 `deepseek/deepseek-chat`。 */
  readonly route?: ModelRoute
  /**
   * 一次调用的生成参数；用于覆盖 provider 默认与模型元数据默认。
   *
   * 这是配置面（CLI flag / profile route 行）交给 loop 的显式值，按
   * `prepareCall()` 的规则与 provider 默认值、模型上限合并；`stop` 没有这两层
   * 默认。省略表示三层默认依次生效，`ChatRequest` 不带对应字段。
   */
  readonly generation?: LlmCallControls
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
  /** 可选的工具执行前守卫（只读工具等）。 */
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
  /**
   * shell 命令的审批函数；缺省时按拒绝处理（未配置不等于允许）。
   * 受信自动化要放行命令必须显式传入。
   */
  readonly approve?: ShellApprover
  /**
   * 计划评审通道；没有时 `exit_plan` 一律失败关闭。
   *
   * 计划本身不强制任何工具面，退出只能由人批准或拒绝：CLI 用终端提问，
   * Web 用审批弹层，测试注入替身。省略时模型仍能进入计划，但无法经评审
   * 退出（只能由用户 `/plan off`）。
   */
  readonly reviewPlan?: PlanReviewer
  /** 测试或自定义后端用：替换 provider 工厂。 */
  readonly llmFactory?: ProviderFactory
  /**
   * 会话级 token 预算；省略表示不设预算（行为与旧版一致）。
   *
   * 预算是**会话累计**语义：恢复时按会话 record 里已记录的 usage 重建已用量，
   * 所以重启后仍然生效。显式给出的预算会写回会话头；没有显式给出时沿用会话头
   * 里已有的预算。设置后可在运行期经 `Harness.setBudget()` / HTTP 更新。
   */
  readonly budget?: SessionBudget
}

