/**
 * harness HTTP API：只处理 `/api/*`，不拥有页面、端口或 harness 组装。
 *
 * 客户端（Web/桌面/SDK）可以复用这些路由；鉴权、并发与 SSE 生命周期都在
 * 这个包里，静态页面留在宿主。会话状态来自传入的 `Harness`。
 *
 * @module @new-harness/host-api
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { IMAGE_MEDIA_TYPES } from '@new-harness/attachment'
import type { FileAttachmentRef, ImageAttachmentRef, ImageMediaType } from '@new-harness/attachment'
import type { AgentMode, BudgetUsage, CompactNowOutcome, Harness, ModelSelection } from '@new-harness/base'
import { normalizeSessionBudget } from '@new-harness/base'
import type { SessionBudget } from '@new-harness/base'
import { CompactionError } from '@new-harness/compaction'
import type { CompactionErrorCode } from '@new-harness/compaction'
import { projectTurns } from '@new-harness/session-projection'
import { MODE_DECISION_KEY } from '@new-harness/record'
import type { ModeDecisionData } from '@new-harness/record'
import type { ApprovalBroker } from './approval.ts'
import { isLoopbackHostHeader, isSameOriginRequest, isStateChangingMethod } from './origin.ts'

export * from './approval.ts'
export * from './origin.ts'

/**
 * 会话最近一步的上下文压力。
 *
 * 结构性字段：host-api 只声明形状，估算本身由 token-meter 回放 record 得到，
 * 由宿主投影进载荷。
 */
export interface ContextPressurePayload {
  /** 最近一步的输入 token 估算总量。 */
  readonly estimatedInputTokens: number
  /** 该估算的分母：模型上下文窗口；模型能力没有声明时省略。 */
  readonly contextWindow?: number
  /** `estimatedInputTokens / contextWindow`；没有窗口时省略。 */
  readonly ratio?: number
  /** 总量是否漏掉了未估算的图片。 */
  readonly partial: boolean
}

/** `GET /api/status` 的状态载荷。 */
export interface StatusPayload {
  /** 载荷版本；当前为 1。 */
  readonly schemaVersion: 1
  /** 当前会话 id。 */
  readonly sessionId: string
  /** harness home。 */
  readonly home: string
  /** 工具工作目录。 */
  readonly cwd: string
  /** 默认模型名。 */
  readonly model: string
  /** 默认 provider 名。 */
  readonly provider: string
  /** 是否还能接收新消息。 */
  readonly accepting: boolean
  /** 是否正在关闭。 */
  readonly closing: boolean
  /** 会话存储是否健康；宿主没有独立探测时省略，不要用常量冒充。 */
  readonly storageHealthy?: boolean
  /** 当前会话的 token 预算；没有设置预算时省略。 */
  readonly budget?: SessionBudget
  /** 当前会话累计已用 token；没有设置预算时省略（避免给旧宿主加字段）。 */
  readonly usage?: BudgetUsage
  /**
   * 当前会话最近一步的上下文压力；宿主不填时省略。
   */
  readonly context?: ContextPressurePayload
}

/**
 * `GET /api/modes` 里的一行。
 *
 * 只给 id、描述与是否内置：列表不需要把每个模式的能力表与组织方式都发一遍，
 * 详情由 `GET /api/modes/:id` 给出。
 */
export interface ModeSummary {
  /** 模式 id（小写 kebab-case）。 */
  readonly id: string
  /** 人类可读的一句话说明；模式没写时省略。 */
  readonly description?: string
  /**
   * 是否是内置模式。
   *
   * 同名文件覆盖内置模式时这里是 false：磁盘上的那份才是生效的定义，
   * `DELETE` 能删掉它，删掉后回落到内置版本。
   */
  readonly builtin: boolean
}

/** `GET /api/modes/:id` 的响应体。 */
export interface ModeDetailPayload {
  /** 模式本体：id / 描述 / 能力 / 组织 / 策略 / prompt；不含模型、工具名或拓扑。 */
  readonly mode: AgentMode
  /** 是否是内置模式（文件覆盖时为 false）。 */
  readonly builtin: boolean
  /** 模式文件原文；内置模式没有文件时是规范化后的文本。 */
  readonly content: string
}

/**
 * 把会话的预算与累计用量投影成状态字段。
 *
 * 只在真的设置了预算时给字段：未设预算的会话状态载荷保持旧形状，客户端不需要
 * 兼容新字段就能继续工作。
 * @param harness - 当前 harness。
 * @returns 要展开进状态/会话载荷的字段。
 */
function budgetFields(harness: Harness): { budget?: SessionBudget; usage?: BudgetUsage } {
  const budget = harness.budget
  if (budget === undefined) return {}
  return { budget, usage: harness.budgetUsage }
}

/** `GET /api/jobs` 里的一行任务。 */
export interface JobRow {
  /** 稳定任务 id。 */
  readonly id: string
  /** 任务类型，例如 `shell`。 */
  readonly kind: string
  /** 发起任务的工具；历史行缺该字段时省略。 */
  readonly tool?: string
  /** 一行可读标签。 */
  readonly label: string
  /**
   * 状态：运行中的实时状态，或从 record 折叠出来的历史结算状态。
   *
   * `unknown` 表示日志里只有 `job/start`、没有 `job/end`：这是不完整历史，
   * 不能推断成完成或失败，也不能重放。
   */
  readonly status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed' | 'unknown'
  /** 退出码；没有进程或历史里没有记录时省略。 */
  readonly exitCode?: number | null
  /** 启动时间（epoch 毫秒）。 */
  readonly startedAt: number
  /** 结算时间；未结算或历史缺失时省略。 */
  readonly endedAt?: number
  /** 结算说明。 */
  readonly detail?: string
  /** 拥有任务的会话 id；省略表示无主。 */
  readonly owner?: string
  /** 任务是否仍由本进程的注册表跟踪（有输出环、可停止）。 */
  readonly live: boolean
  /** 累计输出字节数；历史行没有输出环时省略。 */
  readonly outputBytes?: number
  /** 有界环里保留的输出字节数；历史行省略。 */
  readonly retainedBytes?: number
}

/** `GET /api/jobs` 的载荷。 */
export interface JobsPayload {
  /** 载荷版本；当前为 1。 */
  readonly schemaVersion: 1
  /** 本 harness 是否挂载了任务注册表。 */
  readonly available: boolean
  /** 当前会话可见的任务：自己的任务加无主任务，按启动时间从新到旧。 */
  readonly jobs: readonly JobRow[]
}

/** `GET /api/jobs/:id/output` 的载荷。 */
export interface JobOutputPayload {
  /** 任务 id。 */
  readonly id: string
  /** 任务状态。 */
  readonly status: JobRow['status']
  /** 是否有实时输出环（历史任务没有）。 */
  readonly live: boolean
  /** 读到的文本；历史任务为空。 */
  readonly output: string
  /** 这段文本起始的绝对字节偏移。 */
  readonly from: number
  /** 这段文本结束的绝对字节偏移。 */
  readonly nextOffset: number
  /** 因环淘汰而读不到的字节数。 */
  readonly lostBytes: number
  /** 累计输出字节数。 */
  readonly outputBytes: number
  /** 没有实时输出环时为 true，`reason` 说明原因。 */
  readonly unavailable?: boolean
  /** 不可用原因。 */
  readonly reason?: string
}

/** `POST /api/jobs/:id/kill` 的载荷。 */
export interface JobKillPayload {
  /** `requested` 表示已发出取消并等结算，`already-finished` 表示任务早已结算。 */
  readonly outcome: 'requested' | 'already-finished'
  /** 结算后的任务行。 */
  readonly job: JobRow
}

/**
 * `GET /api/tasks` 里的一次 attempt。
 *
 * 与 `@new-harness/tasks` 的 `TaskAttempt` 同形；host-api 只做结构投影，不依赖
 * 该包（服务可能没有挂载）。
 */
export interface TaskAttemptRow {
  /** 1-based attempt 序号。 */
  readonly attempt: number
  /** 这次 attempt 的状态。 */
  readonly status: string
  /** 交给 jobs 的 job id。 */
  readonly jobId?: string
  /** 启动时间（epoch 毫秒）。 */
  readonly startedAt?: number
  /** 结束时间（epoch 毫秒）。 */
  readonly endedAt?: number
  /** 失败/中断原因。 */
  readonly error?: string
  /** 结果摘要。 */
  readonly result?: string
}

/** `GET /api/tasks` 里的一行持久任务。 */
export interface TaskRow {
  /** 任务 id。 */
  readonly id: string
  /** 任务类型（v1 只有 `shell`）。 */
  readonly kind: string
  /** 一行标题。 */
  readonly title: string
  /** 执行指令。 */
  readonly instruction: string
  /** pending / running / completed / failed / interrupted / cancelled。 */
  readonly status: string
  /** 已开始的 attempt 数。 */
  readonly attempts: number
  /** 每次 attempt 的记录。 */
  readonly history: readonly TaskAttemptRow[]
  /** 创建它的会话；无主时省略。 */
  readonly owner?: string
  /** 创建时间。 */
  readonly createdAt: number
  /** 最近状态变化时间。 */
  readonly updatedAt: number
  /** 当前或最近 job id。 */
  readonly jobId?: string
  /** 失败/中断原因。 */
  readonly error?: string
  /** 结果摘要。 */
  readonly result?: string
}

/** `GET /api/tasks` 的载荷。 */
export interface TasksPayload {
  /** 载荷版本；当前为 1。 */
  readonly schemaVersion: 1
  /** 本 harness 是否挂载了持久任务库。 */
  readonly available: boolean
  /** 当前会话可见的任务，按更新时间从新到旧。 */
  readonly tasks: readonly TaskRow[]
}

/** 任务服务的最小结构形状；`@new-harness/tasks` 是可选挂载。 */
interface TaskServiceLike {
  list(owner?: string): Promise<readonly TaskRow[]>
  get(id: string, owner?: string): Promise<TaskRow | undefined>
  create(input: {
    readonly title: string
    readonly instruction: string
    readonly kind?: string
    readonly owner?: string
  }): Promise<TaskRow>
  start(id: string, owner?: string): Promise<TaskRow>
  retry(id: string, owner?: string): Promise<TaskRow>
  cancel(id: string, owner?: string): Promise<TaskRow>
}

/**
 * 把一个任务投影成 HTTP 行；字段一一对应，保持 history 的只读拷贝。
 * @param task - 服务返回的任务。
 * @returns HTTP 行。
 */
function taskRowOf(task: TaskRow): TaskRow {
  return {
    id: task.id,
    kind: task.kind,
    title: task.title,
    instruction: task.instruction,
    status: task.status,
    attempts: task.attempts,
    history: task.history.map((attempt) => ({
      attempt: attempt.attempt,
      status: attempt.status,
      ...(attempt.jobId === undefined ? {} : { jobId: attempt.jobId }),
      ...(attempt.startedAt === undefined ? {} : { startedAt: attempt.startedAt }),
      ...(attempt.endedAt === undefined ? {} : { endedAt: attempt.endedAt }),
      ...(attempt.error === undefined ? {} : { error: attempt.error }),
      ...(attempt.result === undefined ? {} : { result: attempt.result }),
    })),
    ...(task.owner === undefined ? {} : { owner: task.owner }),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.jobId === undefined ? {} : { jobId: task.jobId }),
    ...(task.error === undefined ? {} : { error: task.error }),
    ...(task.result === undefined ? {} : { result: task.result }),
  }
}

/**
 * 从 `/api/tasks/<id>/<suffix>` 里解出任务 id。
 * @param pathname - 请求路径。
 * @param suffix - 末尾动作段，例如 `/start`。
 * @returns 任务 id；路径形状不对时为 undefined。
 */
function decodeTaskId(pathname: string, suffix: string): string | undefined {
  const raw = pathname.slice('/api/tasks/'.length, pathname.length - suffix.length)
  if (raw === '' || raw.includes('/')) return undefined
  try {
    const id = decodeURIComponent(raw)
    return id === '' ? undefined : id
  } catch {
    return undefined
  }
}

/**
 * `GET /api/models` 里一个模型的能力元数据。
 *
 * 字段与 LLM 包的模型目录对齐；声明方没给的字段不出现在 JSON 里，这里也不补默认值。
 */
export interface ModelsProviderModel {
  /** provider 理解的模型名。 */
  readonly id: string
  /** 给用户看的名称。 */
  readonly label?: string
  /** 上下文窗口。 */
  readonly contextWindow?: number
  /** 单次输出上限。 */
  readonly maxOutputTokens?: number
  /** 可用推理力度。 */
  readonly reasoningEfforts?: readonly { readonly id: string; readonly label?: string }[]
  /** 接受的输入模态。 */
  readonly inputModalities?: readonly ('text' | 'image')[]
  /** 追加系统提示词的位置策略。 */
  readonly systemPromptUpdate?: 'in-history' | 'leading'
  /** 端点声明的输入价格（每百万 token）；0 表示端点声明这项免费。 */
  readonly priceIn?: number
  /** 端点声明的输出价格（每百万 token）。 */
  readonly priceOut?: number
}

/**
 * `GET /api/models` 里的一个 provider 及其模型目录。
 *
 * 形状是 LLM 注册表 `LlmProviderInfo` 的结构子集；host-api 不依赖 llm 包，
 * 由宿主把注册表视图投影成这个形状。
 */
export interface ModelsProviderInfo {
  /** provider 身份。 */
  readonly id: string
  /** 给用户看的名称。 */
  readonly label?: string
  /** 当前是否可用；配置校验失败时为 false。 */
  readonly configured: boolean
  /** 配置失败的原因；可用时省略。 */
  readonly error?: string
  /** 该 provider 的模型目录（最近一次成功发现的缓存）；没有成功刷新过时为空数组。 */
  readonly models: readonly ModelsProviderModel[]
  /**
   * 最近一次发现失败的原因；那次失败之前的成功列表仍保留在 `models` 里。
   *
   * 没有失败过、或失败后重新刷新成功时省略。
   */
  readonly catalogError?: string
}

/** `GET /api/models` 的模型目录。 */
export interface ModelsPayload {
  /** 载荷版本；当前为 1。 */
  readonly schemaVersion: 1
  /** 默认路由。 */
  readonly default: { readonly model: string; readonly provider: string }
  /** 可选的主路由列表。 */
  readonly primaryRoutes: readonly { readonly name: string; readonly model: string; readonly provider: string }[]
  /**
   * 当前会话的模型选择；宿主不提供时省略。
   *
   * 与 `default` 不同：`default` 是配置面的默认路由，这里是会话实际在用的
   * provider / 模型 / 推理力度（切换过之后与默认不同）。
   */
  readonly selection?: ModelSelection
  /** 已挂载的 provider 与模型目录；宿主不提供时省略。 */
  readonly providers?: readonly ModelsProviderInfo[]
  /**
   * profile 的 `llm.json` 诊断，例如 `llm.json: unknown provider "local-proxy"`。
   *
   * 与 `Harness.llmWarnings` 同源；没有诊断时是空数组，宿主不提供时省略。
   */
  readonly llmWarnings?: readonly string[]
}

/**
 * `GET /api/llm` 里一个 provider 的配置视图。
 *
 * 形状是注册表 `LlmProviderInfo` 加上配置面的事实：生效 baseURL、密钥来源与
 * 掩码。任何字段都不携带密钥明文：`apiKeyMasked` 只是给人看的掩码，原始 key
 * 永远不出现在 API 响应里。
 */
export interface LlmConfigProvider {
  /** provider 身份。 */
  readonly id: string
  /** 给用户看的名称。 */
  readonly label?: string
  /** 当前生效的 baseURL（文件覆盖 ?? 环境变量 ?? 描述默认值）。 */
  readonly baseURL?: string
  /** 描述里的默认 baseURL；表单可用作占位。 */
  readonly defaultBaseURL?: string
  /** 当前生效的密钥环境变量名；这里只有名字，没有密钥。 */
  readonly apiKeyEnv?: string
  /** 该环境变量在当前进程里是否有非空值。 */
  readonly apiKeyEnvSet: boolean
  /**
   * 已存进 `<home>/llm.json` 的密钥掩码。
   *
   * 只有文件里真的存了 key 时才出现；没有该字段表示配置面没存 key。掩码规则由
   * 宿主决定，不能还原成明文。
   */
  readonly apiKeyMasked?: string
  /** 当前是否可用；配置校验失败时为 false。 */
  readonly configured: boolean
  /** 配置失败的原因；可用时省略。 */
  readonly error?: string
  /** 最近一次发现失败的原因；成功后省略。 */
  readonly catalogError?: string
  /** 模型目录（最近一次成功发现的缓存）；没有成功刷新过时为空数组。 */
  readonly models: readonly ModelsProviderModel[]
}

/** `GET /api/llm` 的响应体：模型配置页读它，`PUT` 成功后原样返回同一形状。 */
export interface LlmConfigPayload {
  /** 载荷版本；当前为 1。 */
  readonly schemaVersion: 1
  /** 配置文件的 harness home；`llm.json` 就在它下面。 */
  readonly home: string
  /**
   * 部署默认模型：`llm.json` 顶层 `default` 的已校验值。
   *
   * 入口没有显式 route 时宿主用它作为 route；文件没写、写坏或 provider 未挂载时
   * 省略，此时 route 回落到入口、profile 或内置缺省。
   */
  readonly default?: { readonly model: string; readonly provider: string }
  /**
   * 判定者模型：`llm.json` 顶层 `judge` 的已校验值。
   *
   * 省略表示判定跟着干活的那条路由走，不是「判定没开」。判定与部署默认是同一个
   * 层级的两件事：都描述"哪条路由服务哪个用途"，都不改当前会话。
   */
  readonly judge?: { readonly model: string; readonly provider: string }
  /** 当前会话的模型选择；宿主不提供时省略。 */
  readonly selection?: ModelSelection
  /** 已挂载的 provider 与各自的配置视图。 */
  readonly providers: readonly LlmConfigProvider[]
  /** 解析 `llm.json` 的 warning；没有诊断时为空数组。 */
  readonly warnings: readonly string[]
}

/** `PUT /api/llm` 的请求体：provider 配置增量与/或部署默认模型。 */
export interface LlmConfigUpdate {
  /** 要改的 provider id；只改部署默认模型时省略。 */
  readonly provider?: string
  /** 新 baseURL；`null` 清除覆盖，省略表示不改。 */
  readonly baseURL?: string | null
  /** 新密钥；`null` 清除已存的密钥，省略表示不改。 */
  readonly apiKey?: string | null
  /** 新的密钥环境变量名；`null` 清除覆盖，省略表示不改。 */
  readonly apiKeyEnv?: string | null
  /** 新部署默认模型；`null` 清除，省略表示不改。 */
  readonly default?: { readonly provider: string; readonly model: string } | null
  /** 新判定者模型；`null` 清除（判定改跟部署路由走），省略表示不改。 */
  readonly judge?: { readonly provider: string; readonly model: string } | null
}

/** `PUT /api/llm` 的失败：`status` 是宿主给出的 HTTP 码，路由原样使用。 */
export class LlmConfigError extends Error {
  /** 要回的 HTTP 状态码：调用方能修的问题 400，存储失败 500。 */
  readonly status: number

  /**
   * @param status - HTTP 状态码。
   * @param message - 给调用方看的原因；不得包含密钥。
   */
  constructor(status: number, message: string) {
    super(message)
    this.name = 'LlmConfigError'
    this.status = status
  }
}

/**
 * 校验并规范化 `PUT /api/llm` 的请求体。
 *
 * 三类更新可以同一次提交：provider 配置字段（`baseURL` / `apiKey` /
 * `apiKeyEnv`）、部署默认模型 `default`、判定者模型 `judge`。provider 配置字段
 * 至少要出现一个，且每个都是 `< 非空字符串 | null >`；空串不当成清除，写错的
 * 请求直接 400，不猜意图。`apiKey` 与 `apiKeyEnv` 同时给非 null 值即自相矛盾，400。
 * 两条路由（`default` / `judge`）形状相同：`null` 表示清除，否则必须是
 * `{ provider, model }` 两个非空字符串；它们互不牵连，同一次只改判定不动默认是
 * 正常请求。只改路由时 `provider` 没有归属的 provider 条目，带了就 400，不静默
 * 忽略。
 * @param raw - 解析后的请求体。
 * @returns 规范化后的更新。
 */
function parseLlmConfigUpdate(raw: unknown): LlmConfigUpdate {
  if (!isRecord(raw)) throw new LlmConfigError(400, 'body must be a JSON object')
  const fields = ['baseURL', 'apiKey', 'apiKeyEnv'] as const
  const present = fields.filter((field) => raw[field] !== undefined)
  const hasDefault = raw.default !== undefined
  const hasJudge = raw.judge !== undefined
  if (present.length === 0 && !hasDefault && !hasJudge) {
    throw new LlmConfigError(400, 'PUT /api/llm requires at least one of baseURL, apiKey, apiKeyEnv, default, judge')
  }
  const update: { -readonly [K in keyof LlmConfigUpdate]: LlmConfigUpdate[K] } = {}
  if (present.length > 0) {
    if (typeof raw.provider !== 'string' || raw.provider.trim() === '') {
      throw new LlmConfigError(400, 'provider must be a non-empty string')
    }
    update.provider = raw.provider
    for (const field of present) {
      const value = raw[field]
      if (value === null) {
        update[field] = null
        continue
      }
      if (typeof value !== 'string' || value === '') {
        throw new LlmConfigError(400, `${field} must be a non-empty string or null`)
      }
      update[field] = value
    }
    if (typeof update.apiKey === 'string' && typeof update.apiKeyEnv === 'string') {
      throw new LlmConfigError(400, 'apiKey and apiKeyEnv are mutually exclusive; set exactly one')
    }
  } else if (raw.provider !== undefined) {
    throw new LlmConfigError(400, 'provider is only used together with baseURL, apiKey or apiKeyEnv')
  }
  if (hasDefault) update.default = parseRouteUpdate(raw.default, 'default')
  if (hasJudge) update.judge = parseRouteUpdate(raw.judge, 'judge')
  return update
}

/**
 * 校验一条路由更新（`default` 或 `judge`）。
 * @param value - 请求体里那条路由的原始值。
 * @param name - 字段名，只用于错误文本。
 * @returns `null`（清除）或规范化后的 `{ provider, model }`。
 */
function parseRouteUpdate(
  value: unknown,
  name: 'default' | 'judge',
): { readonly provider: string; readonly model: string } | null {
  if (value === null) return null
  if (
    !isRecord(value)
    || typeof value.provider !== 'string' || value.provider.trim() === ''
    || typeof value.model !== 'string' || value.model.trim() === ''
  ) {
    throw new LlmConfigError(400, `${name} must be { provider, model } with non-empty strings, or null`)
  }
  return { provider: value.provider, model: value.model }
}

/** 目录树里的一个条目。 */
export interface TreeEntry {
  /** 文件名。 */
  readonly name: string
  /** 相对 cwd 的路径。 */
  readonly path: string
  /** 是否为目录。 */
  readonly directory: boolean
  /** 是否为符号链接。 */
  readonly link: boolean
}

/** `GET /api/tree` 的目录载荷。 */
export interface TreePayload {
  /** 一层目录项。 */
  readonly entries: readonly TreeEntry[]
  /** 条目超过上限时被截断。 */
  readonly truncated: boolean
}

/** `GET /api/file` 的文件载荷。 */
export interface FilePayload {
  /** 文件文本。 */
  readonly text: string
}

/**
 * `POST /api/attachments` 的响应体。
 *
 * 引用是纯 JSON；字节已经按内容寻址落在 harness home 的附件存储里。图片与
 * 文件的引用形状不同：图片可能带宽高，文件一定带展示名。
 */
export interface AttachmentPayload {
  /** 已持久化的图片或文件引用。 */
  readonly ref: ImageAttachmentRef | FileAttachmentRef
}

/** 单个 chat 请求允许的内容块数；防止客户端一次塞入过多附件引用。 */
const MAX_CHAT_BLOCKS = 32

/**
 * 判断值是否为非数组的普通对象。
 * @param value - 待判断的值。
 * @returns 是普通对象时为 true。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 判断值是否为附件 seam 认识的图片 MIME 类型。
 * @param value - 待判断的值。
 * @returns 是图片 MIME 时为 true。
 */
function isImageMediaType(value: unknown): value is ImageMediaType {
  return typeof value === 'string' && IMAGE_MEDIA_TYPES.some((entry) => entry === value)
}

/**
 * 校验客户端给出的图片引用形状。
 *
 * 只校验引用可安全转成 JSON 并交给 attachments 读取；内容是否真的存在由
 * `has()` / `read()` 决定。
 * @param value - 请求里的引用。
 * @returns 收窄后的引用；形状不合法时为 undefined。
 */
function imageRefOf(value: unknown): ImageAttachmentRef | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.id !== 'string' || value.id === '') return undefined
  if (!isImageMediaType(value.mediaType)) return undefined
  if (typeof value.size !== 'number' || !Number.isFinite(value.size) || value.size < 0) return undefined
  if (typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256)) return undefined
  if (value.name !== undefined && typeof value.name !== 'string') return undefined
  return Object.freeze({
    id: value.id,
    mediaType: value.mediaType,
    size: value.size,
    sha256: value.sha256,
    ...(value.name === undefined ? {} : { name: value.name }),
  })
}

/**
 * 校验客户端给出的文件引用形状。
 *
 * 文件不限图片白名单，只要求 mediaType 形如 `type/subtype`；内容是否真的
 * 存在由 `readFile()` 决定。
 * @param value - 请求里的引用。
 * @returns 收窄后的引用；形状不合法时为 undefined。
 */
function fileRefOf(value: unknown): FileAttachmentRef | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.id !== 'string' || value.id === '') return undefined
  if (typeof value.mediaType !== 'string' || !/^[^\s/]+\/[^\s/]+$/.test(value.mediaType)) return undefined
  if (typeof value.size !== 'number' || !Number.isFinite(value.size) || value.size < 0) return undefined
  if (typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256)) return undefined
  if (typeof value.name !== 'string' || value.name === '') return undefined
  // 地址由宿主上传时写进引用；工具只在这个地址位于只读根内时能读到，所以这里
  // 只校验它是个非空字符串，不再拼路径。
  if (typeof value.path !== 'string' || value.path === '') return undefined
  return Object.freeze({
    id: value.id,
    mediaType: value.mediaType,
    size: value.size,
    sha256: value.sha256,
    name: value.name,
    path: value.path,
  })
}

/** `blocks` 里的一条图片块；只带引用，字节由附件服务提供。 */
export interface ChatImageBlock {
  /** 块类型判别字段。 */
  readonly type: 'image'
  /** 已上传图片的引用。 */
  readonly attachment: ImageAttachmentRef
}

/** `blocks` 里的一条文件块；只带引用，字节由附件服务提供。 */
export interface ChatFileBlock {
  /** 块类型判别字段。 */
  readonly type: 'file'
  /** 已上传文件的引用。 */
  readonly attachment: FileAttachmentRef
}

/** `POST /api/chat` 接受的一条内容块：文本、图片引用或文件引用。 */
export type ChatRequestBlock =
  | { readonly type: 'text'; readonly text: string }
  | ChatImageBlock
  | ChatFileBlock

/** `blocks` 校验结果：成功时给出块与拼好的文本。 */
type ParsedChatBlocks =
  | { readonly blocks: readonly ChatRequestBlock[]; readonly text: string }
  | { readonly error: string }

/**
 * 校验 `POST /api/chat` 的 `blocks`。
 *
 * 约束：非空数组、块数上限、每块类型已知、图片/文件引用形状合法；整体必须
 * 含非空文本块或至少一份附件。文本块原顺序拼成扁平 `content`。
 * @param value - 请求里的 `blocks`。
 * @returns 内容块与扁平文本，或一条可直接返回给客户端的错误。
 */
function parseChatBlocks(value: unknown): ParsedChatBlocks {
  if (!Array.isArray(value) || value.length === 0) return { error: 'blocks must be a non-empty array' }
  if (value.length > MAX_CHAT_BLOCKS) {
    return { error: `blocks must contain at most ${MAX_CHAT_BLOCKS} entries` }
  }
  const blocks: ChatRequestBlock[] = []
  let text = ''
  let hasAttachment = false
  for (const [index, block] of value.entries()) {
    if (!isRecord(block)) return { error: `blocks[${index}] must be an object` }
    if (block.type === 'text') {
      if (typeof block.text !== 'string') return { error: `blocks[${index}].text must be a string` }
      if (block.text === '') continue
      blocks.push({ type: 'text', text: block.text })
      text += block.text
      continue
    }
    if (block.type === 'image') {
      const attachment = imageRefOf(block.attachment)
      if (attachment === undefined) return { error: `blocks[${index}].attachment is not a valid image reference` }
      blocks.push({ type: 'image', attachment })
      hasAttachment = true
      continue
    }
    if (block.type === 'file') {
      const attachment = fileRefOf(block.attachment)
      if (attachment === undefined) return { error: `blocks[${index}].attachment is not a valid file reference` }
      blocks.push({ type: 'file', attachment })
      hasAttachment = true
      continue
    }
    return { error: `blocks[${index}].type must be "text", "image" or "file"` }
  }
  if (text.trim() === '' && !hasAttachment) return { error: 'blocks must contain non-empty text or an attachment' }
  return { blocks, text }
}

/**
 * 附件错误码到 HTTP 状态码的映射；未知错误统一 400。
 * @param error - 附件服务抛出的错误。
 * @returns 状态码。
 */
function attachmentErrorStatus(error: unknown): number {
  const code = isRecord(error) ? error.code : undefined
  if (code === 'UNSUPPORTED_MEDIA_TYPE') return 415
  if (code === 'TOO_LARGE') return 413
  if (code === 'QUOTA_EXCEEDED') return 507
  return 400
}

/** 一个模型在会话里的用量与成本。 */
export interface UsageModelRow {
  /** 模型 id。 */
  readonly model: string
  /** 调用次数。 */
  readonly calls: number
  /** 累计输入 token。 */
  readonly inputTokens: number
  /** 累计输出 token。 */
  readonly outputTokens: number
  /** 成本；价格表没有该模型时省略。 */
  readonly total?: number
}

/** `GET /api/commands` 里的一行：一条斜杠命令的名字与说明。 */
export interface SlashCommandPayload {
  /** 命令名，即 `/` 后面要输入的那一段。 */
  readonly name: string
  /** 一句话说明。 */
  readonly description: string
}

/** `GET /api/commands` 的命令清单。 */
export interface CommandsPayload {
  /** 载荷版本；当前为 1。 */
  readonly schemaVersion: 1
  /** 命令清单；命令目录不存在时是空数组。 */
  readonly commands: readonly SlashCommandPayload[]
}

/**
 * 一条灵感：灵感集里的一条想法。
 *
 * `text` 是正文，`at` 是宿主写入时的 ISO 时间；顺序由返回数组给出。
 */
export interface NoteEntry {
  /** 正文，非空。 */
  readonly text: string
  /** 写入时间（ISO 8601）。 */
  readonly at: string
}

/** `GET /api/notes` 的灵感集载荷。 */
export interface NotesPayload {
  /** 载荷版本；当前为 1。 */
  readonly schemaVersion: 1
  /** 灵感条目，按写入顺序从旧到新。 */
  readonly notes: readonly NoteEntry[]
}

/** `GET /api/usage` 的会话用量。 */
export interface UsagePayload {
  /** 载荷版本；当前为 1。 */
  readonly schemaVersion: 1
  /** 会话 id。 */
  readonly sessionId: string
  /** 有 usage 的模型调用次数。 */
  readonly calls: number
  /** 累计输入 token。 */
  readonly inputTokens: number
  /** 累计输出 token。 */
  readonly outputTokens: number
  /** 金额单位；价格表缺失时省略。 */
  readonly currency?: string
  /** 有价格的模型成本之和；没有可计价调用时省略。 */
  readonly total?: number
  /** 按模型的用量，按模型 id 升序。 */
  readonly models: readonly UsageModelRow[]
  /** 查不到价格的调用数。 */
  readonly unknownCalls: number
  /** 当前会话最近一步的上下文压力；宿主不填时省略。 */
  readonly context?: ContextPressurePayload
}

/** 任务注册表返回的一份投影（与 `@new-harness/jobs` 的 `JobView` 结构一致）。 */
interface JobServiceView {
  /** 任务 id。 */
  readonly id: string
  /** 任务类型。 */
  readonly kind: string
  /** 发起任务的工具。 */
  readonly tool?: string
  /** 一行标签。 */
  readonly label: string
  /** 拥有会话；无主任务省略。 */
  readonly owner?: string
  /** 实时状态。 */
  readonly status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
  /** 退出码。 */
  readonly exitCode?: number | null
  /** 启动时间。 */
  readonly startedAt: number
  /** 结算时间。 */
  readonly endedAt?: number
  /** 累计输出字节数。 */
  readonly outputBytes: number
  /** 环里保留的字节数。 */
  readonly retainedBytes: number
  /** 结算说明。 */
  readonly detail?: string
}

/** 任务注册表里 host-api 用到的最小形状；不 import jobs 包的类型。 */
interface JobServiceLike {
  /**
   * 列出调用方可见的任务。
   * @param owner - 调用方会话 id。
   */
  list(owner?: string): readonly JobServiceView[]
  /**
   * 取一个可见任务。
   * @param id - 任务 id。
   * @param owner - 调用方会话 id。
   */
  get(id: string, owner?: string): JobServiceView | undefined
  /**
   * 按绝对偏移读保留输出，不推进模型游标。
   * @param id - 任务 id。
   * @param owner - 调用方会话 id。
   * @param offset - 起始绝对字节偏移。
   */
  readAt(id: string, owner?: string, offset?: number): {
    readonly job: JobServiceView
    readonly output: string
    readonly from: number
    readonly nextOffset: number
    readonly lostBytes: number
  }
  /**
   * 取消任务并等结算。
   * @param id - 任务 id。
   * @param owner - 调用方会话 id。
   * @param reason - 取消原因。
   */
  kill(id: string, owner?: string, reason?: string): Promise<JobServiceView>
}

/**
 * 把注册表投影转成 API 行。
 * @param view - 注册表投影。
 * @returns API 行。
 */
function jobRowOf(view: JobServiceView): JobRow {
  return {
    id: view.id,
    kind: view.kind,
    ...(view.tool === undefined ? {} : { tool: view.tool }),
    label: view.label,
    status: view.status,
    ...(view.exitCode === undefined ? {} : { exitCode: view.exitCode }),
    startedAt: view.startedAt,
    ...(view.endedAt === undefined ? {} : { endedAt: view.endedAt }),
    ...(view.detail === undefined ? {} : { detail: view.detail }),
    ...(view.owner === undefined ? {} : { owner: view.owner }),
    live: true,
    outputBytes: view.outputBytes,
    retainedBytes: view.retainedBytes,
  }
}

/**
 * 从会话 record 折叠历史任务行。
 *
 * 只认 `job/start` / `job/end`；只有 start 没有 end 的行状态是 `unknown`——
 * 不完整历史不能被推断成完成或失败，也不参与重放。
 * @param events - 会话 record 事件。
 * @returns 任务 id → 历史行。
 */
function historyJobRows(events: readonly { readonly type: string; readonly time: number; readonly data: unknown }[]): Map<string, JobRow> {
  const rows = new Map<string, JobRow>()
  for (const event of events) {
    if (!isRecord(event.data)) continue
    const data = event.data
    if (event.type === 'job/start') {
      if (typeof data.id !== 'string' || typeof data.kind !== 'string' || typeof data.label !== 'string') continue
      rows.set(data.id, {
        id: data.id,
        kind: data.kind,
        ...(typeof data.tool === 'string' ? { tool: data.tool } : {}),
        label: data.label,
        status: 'unknown',
        startedAt: typeof data.startedAt === 'number' ? data.startedAt : event.time,
        live: false,
      })
      continue
    }
    if (event.type !== 'job/end') continue
    if (typeof data.id !== 'string') continue
    const current = rows.get(data.id)
    if (current === undefined) continue
    const status = data.status === 'completed' || data.status === 'killed' || data.status === 'failed'
      ? data.status
      : 'unknown'
    rows.set(data.id, {
      ...current,
      status,
      ...(typeof data.exitCode === 'number' || data.exitCode === null ? { exitCode: data.exitCode } : {}),
      ...(typeof data.endedAt === 'number' ? { endedAt: data.endedAt } : {}),
      ...(typeof data.detail === 'string' ? { detail: data.detail } : {}),
    })
  }
  return rows
}

/**
 * 合并实时任务与历史任务：实时行优先，历史行补上已不在进程里的任务。
 * @param live - 注册表实时行。
 * @param history - record 折叠出来的历史行。
 * @returns 按启动时间从新到旧的行。
 */
function mergeJobRows(live: readonly JobRow[], history: ReadonlyMap<string, JobRow>): JobRow[] {
  const merged = [...live]
  const liveIds = new Set(live.map((row) => row.id))
  for (const [id, row] of history) {
    if (!liveIds.has(id)) merged.push(row)
  }
  return merged.sort((left, right) => right.startedAt - left.startedAt)
}

/**
 * 从 `/api/jobs/<id>/<suffix>` 里解出任务 id。
 * @param pathname - 请求路径。
 * @param suffix - 末尾动作段，例如 `/output` 或 `/kill`。
 * @returns 任务 id；路径形状不对时为 undefined。
 */
function decodeJobId(pathname: string, suffix: string): string | undefined {
  const raw = pathname.slice('/api/jobs/'.length, pathname.length - suffix.length)
  if (raw === '' || raw.includes('/')) return undefined
  try {
    const id = decodeURIComponent(raw)
    return id === '' ? undefined : id
  } catch {
    return undefined
  }
}

/**
 * 从路径末段解出一个非空标识。
 * @param raw - 已经切掉前缀的路径末段。
 * @returns 解码后的标识；空段或含 `/` 时为 undefined。
 */
function decodePathSegment(raw: string): string | undefined {
  if (raw === '' || raw.includes('/')) return undefined
  try {
    const value = decodeURIComponent(raw)
    return value === '' ? undefined : value
  } catch {
    return undefined
  }
}

/** 模式路由的结果：选中哪个模式，以及模型给的一句话理由。 */
export interface ModeRouteResult {
  /** 选中的 Agent 模式 id。 */
  readonly mode: string
  /** 模型给的一句话理由。 */
  readonly reason?: string
  /** 判定那次调用落到的 provider。 */
  readonly provider: string
  /** 判定那次调用使用的模型。 */
  readonly model: string
  /** 判定从开始到拿到结论的毫秒数。 */
  readonly ms: number
  /** provider 在终止事件里带回的 token 用量；没带时省略。 */
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number }
}

/** `createHarnessApi()` 的选项。 */export interface HarnessApiOptions {
  /** 当前 harness，或返回当前 harness 的函数（多会话宿主）。 */
  readonly harness: Harness | (() => Harness)
  /** 鉴权回调；返回 false 时 API 统一 401。缺省放行。 */
  readonly authorize?: (request: IncomingMessage) => boolean
  /**
   * 只接受 loopback 的 `Host`（默认本地部署开启）。
   *
   * 开启时 `Host` 必须是 `127.0.0.1`、`localhost` 或 `[::1]`（可带端口），否则
   * 一律 403。它挡的是 DNS rebinding：`Origin` 与 `Host` 的等值比对挡不住
   * 「同一个 evil.com 既写在 Origin 又写在 Host」。非 loopback 部署应改用
   * token，而不是关掉这条。
   */
  readonly requireLoopbackHost?: boolean
  /** JSON 请求体上限；默认 1 MiB。 */
  readonly maxBodyBytes?: number
  /**
   * 列出已保存会话；提供时启用 `GET /api/sessions`。
   *
   * `provider` / `model` / `reasoningEffort` 是会话当前的模型选择，客户端用它
   * 直接显示模型控件而不用打开会话正文；后端没有这些字段时省略。
   */
  readonly listSessions?: () => Promise<readonly {
    id: string
    title?: string
    pinned?: boolean
    updatedAt: number
    provider?: string
    model?: string
    reasoningEffort?: string
    /** 会话的 Agent 模式 id。 */
    mode?: string
    /** 用户显式固定的模式；省略表示跟随策略路由。 */
    pinnedMode?: string
  }[]>
  /**
   * 会话全文搜索；提供时启用 `GET /api/sessions/search?q=&limit=`。
   *
   * 返回实现定义的 `{ sessionId, title?, matches }` 行数组；路由只负责校验
   * 查询与 limit，搜索语义在 session-query 包里。
   */
  readonly searchSessions?: (query: string, options: { readonly limit?: number }) => Promise<unknown>
  /**
   * 读取会话执行轨迹；提供时启用 `GET /api/trace?sessionId=`。
   *
   * 返回 `{ schemaVersion, sessionId, trace }`；未知会话返回 `undefined` 让路由
   * 回 404，构建错误则抛出并回 500。省略 `sessionId` 时路由传当前会话 id。
   */
  readonly trace?: (sessionId: string) => Promise<unknown | undefined>
  /**
   * 运行插件注册的只读 record 视图；提供时启用
   * `GET /api/record-views/<name>?sessionId=&...`。
   *
   * 宿主只转发视图名、会话与查询参数；未知会话或没注册的视图返回 `undefined`
   * 让路由回 404。省略 `sessionId` 时路由传当前会话 id。
   */
  readonly recordView?: (
    name: string,
    sessionId: string,
    args: Readonly<Record<string, string>>,
  ) => Promise<unknown | undefined>
  /** 显式调用插件登记的 record 动作；读取视图不执行动作。 */
  readonly recordAction?: (name: string, sessionId: string, args: unknown, signal: AbortSignal) => Promise<unknown | undefined>
  /** 新建/切换会话；提供时启用 `POST /api/session`。 */
  readonly switchSession?: (target: { sessionId?: string; mode?: string }) => Promise<{ sessionId: string }>
  /**
   * 在已达成的同一会话上切换 Agent 模式；提供时启用 `POST /api/session/mode`。
   *
   * 调用方保证当前没有在跑的一轮。实现负责释放旧 harness 并用同一个会话恢复新
   * 模式；会话数据不丢。`pin` 表示这次切换是用户显式动作（要把会话固定到新
   * 方式）；路由器自动切方式时是 false，不能把自动判定变成 pin。
   */
  readonly switchMode?: (
    sessionId: string,
    mode: string,
    options: { readonly pin: boolean },
  ) => Promise<{ sessionId: string; mode: string; pinnedMode?: string }>
  /**
   * 读会话的用户固定方式；提供时 `GET /api/session` 带 `pinnedMode`。
   *
   * 省略的字段表示没有固定；客户端不把缺字段当成默认值。
   */
  readonly readSessionPin?: (sessionId: string) => Promise<{ pinnedMode?: string }>
  /**
   * 固定或清除会话的固定方式；提供时启用 `POST /api/session/pin`。
   *
   * `null` 表示清除固定；固定一个与当前方式不同的模式等于切换方式，实现必须拒绝。
   */
  readonly setSessionPin?: (
    sessionId: string,
    mode: string | null,
  ) => Promise<{ pinnedMode?: string }>
  /**
   * 判定一条用户消息应该由哪个 Agent 模式接；提供时启用 `POST /api/session/route`。
   *
   * 路由是模型判定，不是关键词分配。`context` 是客户端给的一小段最近对话，
   * 让“开启辩论模式”这类依赖上下文的意图能被理解；没有上下文时只看这条消息。
   * 它只回答模式：让状态上屏是 present 的事，不在路由里。返回 `undefined`
   * 表示这次没有判定（例如会话已经被用户固定到某个方式）：既不改方式，也不
   * 在记录里留一行判定。
   */
  readonly routeMode?: (
    sessionId: string,
    message: string,
    context?: string,
  ) => Promise<ModeRouteResult | undefined>
  /**
   * 删除显式选择的会话；报告逐项结果。
   * API 独占写入期间执行；宿主释放运行时及写租约。
   */
  readonly deleteSessions?: (ids: readonly string[]) => Promise<{
    deleted: readonly string[]
    failures: readonly { id: string; error: string }[]
    sessionId: string
  }>
  /** 修改会话目录的标题、置顶，结果以持久化记录为准。 */
  readonly updateSessionMetadata?: (id: string, patch: { title?: string; pinned?: boolean }) =>
    Promise<{ title?: string; pinned?: boolean }>
  /**
   * 列出 Agent 模式；提供时启用 `GET /api/modes`。
   *
   * 列表只有 id / 描述 / 是否内置；能力、组织与策略走 `readMode`。
   */
  readonly listModes?: () => Promise<readonly ModeSummary[]>
  /**
   * 读一个模式；提供时启用 `GET /api/modes/:id`。
   *
   * 未知 id 返回 `undefined` 让路由回 404；文件坏了就抛出（500），不静默当成不存在。
   */
  readonly readMode?: (id: string) => Promise<ModeDetailPayload | undefined>
  /**
   * 校验一段模式文本；提供时启用 `POST /api/modes/validate`。
   *
   * 通过时返回规范化后的模式；不合法时抛错，路由回 400 并带上原因。
   */
  readonly validateMode?: (id: string, content: string) => AgentMode
  /**
   * 保存一个模式；提供时启用 `POST /api/modes`。
   *
   * 写入前必须校验；返回落盘后读回的模式。
   */
  readonly saveMode?: (id: string, content: string) => Promise<AgentMode>
  /**
   * 删除一个模式文件；提供时启用 `DELETE /api/modes/:id`。
   *
   * 只删文件：内置模式没有文件时返回 false，同名文件覆盖的内置模式删掉后回落到内置。
   */
  readonly deleteMode?: (id: string) => Promise<boolean>
  /** 审批经纪人；提供时启用 SSE approval 与 `POST /api/approval`。 */
  readonly approvalBroker?: ApprovalBroker
  /** 列出已加载插件；提供时启用 `GET /api/plugins`。 */
  readonly listPlugins?: () => readonly {
    name: string
    version?: string
    status?: string
    error?: string
    description?: string
    dependencies?: Readonly<Record<string, string>>
    /** 清单声明的工具/服务权限；只是声明，不是安全边界。 */
    permissions?: {
      readonly tools: readonly string[]
      readonly services?: readonly string[]
    }
    /** 已安装工件的内容哈希；dev 省略。 */
    contentHash?: string
    /** 来源：经事务安装进锁文件，或手工放置的 dev 副本。 */
    source?: 'installed' | 'dev'
  }[]
  /** 从本地目录安装插件包；提供时启用 `POST /api/plugins/install` 的 `path`。 */
  readonly installPlugin?: (path: string) => Promise<unknown>
  /** 从 npm registry 安装插件 spec；提供时启用 `POST /api/plugins/install` 的 `spec`。 */
  readonly installPluginSpec?: (spec: string) => Promise<unknown>
  /** 删除一个已安装的插件包；提供时启用 `POST /api/plugins/remove`。 */
  readonly removePlugin?: (name: string) => Promise<unknown>
  /** 按会话 id 取已打开的 harness；提供时启用 `x-session-id` 路由。 */
  readonly harnessFor?: (sessionId: string) => Harness | undefined
  /** 重载一个插件；提供时启用 `POST /api/plugins/reload`。 */
  readonly reloadPlugin?: (name: string) => Promise<unknown>
  /** 禁用一个插件；提供时启用 `POST /api/plugins/disable`。 */
  readonly disablePlugin?: (name: string) => Promise<unknown>
  /** 启用一个插件；提供时启用 `POST /api/plugins/enable`。 */
  readonly enablePlugin?: (name: string) => Promise<unknown>
  /** 列出活跃 subagent；提供时启用 `GET /api/subagents`。 */
  readonly listSubagents?: () => readonly { childId: string; parentId: string; name: string; depth: number }[]
  /** 停止 subagent；提供时启用 `POST /api/subagents/stop`。 */
  readonly stopSubagent?: (childId: string) => Promise<boolean>
  /** 当前状态；提供时启用 `GET /api/status`。 */
  readonly status?: () => StatusPayload
  /** 模型目录；提供时启用 `GET /api/models`。 */
  readonly models?: () => ModelsPayload | Promise<ModelsPayload>
  /** 读模型配置与目录；提供时启用 `GET /api/llm`。 */
  readonly readLlmConfig?: () => LlmConfigPayload | Promise<LlmConfigPayload>
  /**
   * 保存一个 provider 的模型配置；提供时启用 `PUT /api/llm`。
   *
   * 实现负责校验、落盘 `<home>/llm.json`、让 `ctx.llm` 立即生效并刷新模型目录；
   * 校验或落盘失败时抛 {@link LlmConfigError}，且不得改动已有文件。成功时返回
   * 与 `GET /api/llm` 同形状的新快照。
   */
  readonly saveLlmConfig?: (update: LlmConfigUpdate) => Promise<LlmConfigPayload>
  /** 会话用量；提供时启用 `GET /api/usage`。 */
  readonly usage?: () => UsagePayload
  /**
   * 斜杠命令清单；提供时启用 `GET /api/commands`。
   *
   * 只列名字与说明：模板正文是宿主的事，客户端拿到名字只为弹出菜单。
   */
  readonly commands?: () => CommandsPayload | Promise<CommandsPayload>
  /**
   * 把一条用户文本按斜杠命令展开；提供时 `POST /api/chat`、`/api/session/queue`
   * 与 `/api/session/steer` 都在消息入口调它一次。
   *
   * 不认识的 `/xxx` 是普通消息，必须原样返回；读取失败就抛出，路由回 400 并带上
   * 原因，不退回原文——展开失败却照原样发出，等于让模型看见一条用户没写的 prompt。
   * 带附件（`blocks`）的消息不展开：命令只认纯文本。
   */
  readonly expandSlashCommand?: (text: string) => string | Promise<string>
  /**
   * 读取灵感集；提供时启用 `GET /api/notes`。
   *
   * 宿主从自己的 home 读，本包只声明载荷形状与路由。
   */
  readonly readNotes?: () => NotesPayload | Promise<NotesPayload>
  /**
   * 追加一条灵感；提供时启用 `POST /api/notes`。
   *
   * 只有非空字符串能写入；宿主落盘失败时抛出，路由回 400 并带上原因，不伪装成功。
   *
   * @param text - 灵感正文。
   * @returns 追加后的完整载荷。
   */
  readonly addNote?: (text: string) => NotesPayload | Promise<NotesPayload>
  /** 列一层目录（path 相对 cwd）；提供时启用 `GET /api/tree`。 */
  readonly tree?: (path: string) => Promise<TreePayload>
  /** 读一个文本文件（path 相对 cwd）；提供时启用 `GET /api/file`。 */
  readonly file?: (path: string) => Promise<FilePayload>
  /**
   * 分叉会话；提供时启用 `POST /api/session/fork`。
   *
   * `atSeq` 是**含切点**的事件 seq，允许落在开放轮次中间；省略时由持久化实现
   * 选择最近的轮次边界。
   */
  readonly forkSession?: (input: { readonly sessionId: string; readonly atSeq?: number }) => Promise<string>
}

/** 一个 API 处理器。 */
export interface HarnessApi {
  /**
   * 处理一个 HTTP 请求。
   * @param request - 请求。
   * @param response - 响应。
   */
  handle(request: IncomingMessage, response: ServerResponse): Promise<void>
}

/**
 * 写一个 SSE 事件。
 * @param response - 响应。
 * @param event - 事件名。
 * @param data - JSON 数据。
 */
function sse(response: ServerResponse, event: string, data: unknown): void {
  response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

/**
 * 把手动压缩的稳定错误码映射成 HTTP 状态码。
 *
 * 配置与输入问题（没有容量、窗口装不下摘要输入、配置自相矛盾）是调用方能修的，
 * 回 400；取消是调用方主动中止，回 409；检查点写不进日志是存储/持久化失败，回
 * 500；摘要模型自己失败或输出不可用是上游问题，回 502。响应体带 `code`，调用方
 * 不需要解析错误文本。
 * @param code - `CompactionError.code`。
 * @returns HTTP 状态码。
 */
function compactionStatusOf(code: CompactionErrorCode): number {
  switch (code) {
    case 'CONFIG_INVALID':
    case 'CAPACITY_TOO_SMALL':
    case 'NO_CAPACITY':
    case 'SUMMARY_INPUT_OVER_BUDGET':
      return 400
    case 'CANCELLED':
      return 409
    case 'FLUSH_FAILED':
    case 'PRUNE_WRITE_FAILED':
      return 500
    case 'SUMMARY_TOOLS_UNKNOWN':
    case 'SUMMARY_FAILED':
    case 'SUMMARY_EMPTY':
    case 'SUMMARY_NOT_SMALLER':
      return 502
  }
}

/**
 * 读取原始请求体。
 * @param request - 请求。
 * @param maxBytes - 上限。
 * @returns 字节。
 */
async function bodyBytes(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.byteLength
    if (total > maxBytes) throw new Error('request body too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

/**
 * 读取 JSON 请求体。
 * @param request - 请求。
 * @param maxBytes - 上限。
 * @returns 文本。
 */
async function bodyOf(request: IncomingMessage, maxBytes: number): Promise<string> {
  return (await bodyBytes(request, maxBytes)).toString('utf8')
}

/**
 * 写 JSON 响应。
 * @param response - 响应。
 * @param status - 状态码。
 * @param value - JSON 值。
 */
function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value) + '\n')
}

/** 会话正忙：模式切换/路由/开轮共用同一个会话级判定。 */
class SessionBusyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SessionBusyError'
  }
}

/**
 * 创建 API 处理器。
 * @param options - harness、目录、鉴权与大小限制。
 * @returns 处理器。
 */
export function createHarnessApi(options: HarnessApiOptions): HarnessApi {
  const source = options.harness
  const getHarness: () => Harness = typeof source === 'function' ? source : () => source
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024
  const authorize = options.authorize ?? (() => true)
  const busySessions = new Set<string>()
  // 删除排斥所有其他写请求，包含还在解析正文或模型路由判定的请求。
  let deletingSessions = false
  let writesInFlight = 0
  // 会话级串行队列：busy 检查 + busy 置位 / 模式切换 / 路由判定必须原子。
  // 没有这把锁时两个请求都能先看到“空闲”再各自动作（TOCTOU），dispose 正在跑的轮。
  const sessionQueues = new Map<string, Promise<unknown>>()

  /**
   * 用户文本进会话前的唯一闸口：斜杠命令在这里展开一次。
   *
   * 开答、排队、注入三个入口共用它，谁都不另写一份命令规则；没有展开入口时
   * 原样返回。
   * @param text - 用户输入。
   * @returns 交给模型的正文。
   */
  const expandUserText = async (text: string): Promise<string> =>
    options.expandSlashCommand === undefined ? text : await options.expandSlashCommand(text)

  /**
   * 在某个会话的临界区里执行一次动作。
   * @param sessionId - 会话 id。
   * @param task - 临界区动作。
   * @returns 动作结果。
   */
  const withSessionLock = async <T>(sessionId: string, task: () => Promise<T>): Promise<T> => {
    const previous = sessionQueues.get(sessionId) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const tail = previous.then(() => gate, () => gate)
    sessionQueues.set(sessionId, tail)
    await previous.catch(() => undefined)
    try {
      return await task()
    } finally {
      release()
      if (sessionQueues.get(sessionId) === tail) sessionQueues.delete(sessionId)
    }
  }

  /**
   * 从 header 或 query 取请求指定的会话 id。
   * @param request - 请求。
   * @param url - 已解析 URL。
   * @returns 会话 id；未指定时为 undefined。
   */
  const requestedSession = (request: IncomingMessage, url: URL): string | undefined => {
    const raw = request.headers['x-session-id']
    const header = Array.isArray(raw) ? raw[0] : raw
    const fromHeader = typeof header === 'string' && header.length > 0 ? header : undefined
    return fromHeader ?? url.searchParams.get('sessionId') ?? undefined
  }

  /**
   * 解析请求目标 harness。
   *
   * 单会话宿主（没有 `harnessFor`）只能服务当前会话：请求带的 id 必须与它一致，
   * 一致才返回，否则是 undefined（404）——这是身份核对，不拿当前会话冒充别人。
   * @param request - 请求。
   * @param url - 已解析 URL。
   * @returns harness；指定了别的会话时为 undefined。
   */
  const harnessForRequest = (request: IncomingMessage, url: URL): Harness | undefined => {
    const sessionId = requestedSession(request, url)
    if (sessionId === undefined) return getHarness()
    if (options.harnessFor !== undefined) return options.harnessFor(sessionId)
    const current = getHarness()
    return current.sessionId === sessionId ? current : undefined
  }

  const chat = async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> => {
    const harness = harnessForRequest(request, url)
    if (harness === undefined) {
      json(response, 404, { error: 'session not open' })
      return
    }
    const requestedId = harness.sessionId
    if (process.env.DEBUG_CHAT === '1') process.stderr.write('chat:resolved\\n')
    let message: string
    let blocks: readonly ChatRequestBlock[] | undefined
    try {
      const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { message?: unknown; blocks?: unknown }
      if (parsed.blocks !== undefined) {
        // blocks 优先：文本块拼成扁平 content，message 只在没有 blocks 时使用。
        const parsedBlocks = parseChatBlocks(parsed.blocks)
        if ('error' in parsedBlocks) {
          json(response, 400, { error: parsedBlocks.error })
          return
        }
        message = parsedBlocks.text
        blocks = parsedBlocks.blocks
      } else {
        if (typeof parsed.message !== 'string' || parsed.message.trim().length === 0) {
          json(response, 400, { error: 'message must be a non-empty string' })
          return
        }
        message = parsed.message
      }
    } catch (error) {
      json(response, 400, { error: error instanceof Error ? error.message : String(error) })
      return
    }

    if (process.env.DEBUG_CHAT === '1') process.stderr.write('chat:body-parsed\\n')
    // 命令只认纯文本：带附件的消息正文是用户写给模型看的话，不在这里改写。
    if (blocks === undefined) {
      try {
        message = await expandUserText(message)
      } catch (error) {
        json(response, 400, { error: error instanceof Error ? error.message : String(error) })
        return
      }
    }
    // 判定在锁外做一次模型调用，只读快照、不碰会话状态。判不成不阻断发送：
    // 照当前方式开工，一行写真实原因。判定只产出建议，“换”发生在下面的锁内，
    // 且只有一次。判定结果随消息一起进 agent，由 loop 写在 `turn/start` 之后，
    // 所以刷新后它仍在这一轮的记录里。
    let verdict: ModeRouteResult | undefined
    let verdictError: string | undefined
    if (options.routeMode !== undefined) {
      try {
        verdict = await options.routeMode(requestedId, message)
      } catch (error) {
        verdictError = error instanceof Error ? error.message : String(error)
      }
    }
    let active: Harness
    let decision: ModeDecisionData | undefined
    try {
      const locked = await withSessionLock(requestedId, async () => {
        // 锁内重新解析：模式切换可能刚把会话替换成新 harness。
        const current = harnessForRequest(request, url)
        if (current === undefined) throw new Error('session not open')
        if (busySessions.has(current.sessionId)) {
          // 忙碌时不再只回 409：调用方应改用 queue（下一条消息）或 steer（当前轮下一步）。
          throw new SessionBusyError(
            'agent is busy; queue the message with POST /api/session/queue or inject it into the running turn with POST /api/session/steer',
          )
        }
        let target = current
        const before = current.mode.id
        let failure = verdictError
        if (
          verdict !== undefined
          && options.switchMode !== undefined
          && verdict.mode !== current.mode.id
        ) {
          try {
            // 判成要换：换只在锁内、且此刻没有正在跑的回合。
            await options.switchMode(current.sessionId, verdict.mode, { pin: false })
            target = harnessForRequest(request, url) ?? current
          } catch (error) {
            // 判成但换不成：停在原方式照常开工，行里写换失败的真原因。
            failure = `换了做法但没成功（${error instanceof Error ? error.message : String(error)}）`
          }
        }
        busySessions.add(target.sessionId)
        // 这一轮的判定事实：与写进记录、发给客户端的都是同一份数据。判定返回
        // 空（固定了方式）或根本没有判定入口时，这一轮不留判定行。
        const decided: ModeDecisionData | undefined = verdict === undefined && verdictError === undefined
          ? undefined
          : {
            ...(verdict === undefined ? {} : { mode: verdict.mode }),
            active: target.mode.id,
            ...(target.mode.id === before ? {} : { switchedFrom: before }),
            ...(verdict === undefined
              ? {}
              : {
                provider: verdict.provider,
                model: verdict.model,
                ...(verdict.usage === undefined ? {} : { usage: verdict.usage }),
              }),
            ...(verdict?.reason === undefined ? {} : { reason: verdict.reason }),
            ...(verdict === undefined ? {} : { ms: verdict.ms }),
            ...(failure === undefined ? {} : { error: failure }),
          }
        return { target, decided }
      })
      active = locked.target
      decision = locked.decided
    } catch (error) {
      if (error instanceof SessionBusyError) {
        json(response, 409, { error: error.message })
        return
      }
      if (error instanceof Error && error.message === 'session not open') {
        json(response, 404, { error: 'session not open' })
        return
      }
      throw error
    }
    if (process.env.DEBUG_CHAT === '1') process.stderr.write('chat:locked\\n')
    try {
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    // SSE 头先发出去：客户端在首块输出前就知道这一轮已被接受，而不是等模型。
    response.flushHeaders()
    // 这一轮的用户正文：斜杠命令在这里已经是展开后的 prompt。客户端拿它替换自己
    // 那条乐观消息，气泡显示的与记录里留下的才是同一份文本。
    sse(response, 'input', { text: message })
    // 判定是一行可读的事实：选了谁、谁在开工、为什么，或者是哪一类失败。
    // 它与写进记录的同名事件是同一份数据，客户端用同一个解析路径。
    if (decision !== undefined) sse(response, 'judge', decision)
    const disposers: Array<() => void> = []
    let finished = false
    const onClose = (): void => {
      if (finished) return
      finished = true
      // 客户端走了：挂起的审批立刻拒绝，这一轮按取消收尾。用 response 的 close
      // 而不是 request 的：POST 的请求体读完之后 request 侧不会再有事件，SSE
      // 断开只体现在响应连接上。
      options.approvalBroker?.denyAll()
      active.agent.cancel({ kind: 'user' })
    }
    response.on('close', onClose)
    const offApproval = options.approvalBroker?.onPrompt((prompt) => {
      if (!finished && (prompt.sessionId === undefined || prompt.sessionId === active.sessionId)) {
        sse(response, 'approval', prompt)
      }
    })
    if (offApproval !== undefined) disposers.push(offApproval)
    disposers.push(active.ctx.on('loop/delta', (_agent, text) => {
      if (!finished) sse(response, 'delta', { text })
    }))
    disposers.push(active.ctx.on('record/append', (record, event) => {
      if (finished || record.id !== active.record.id) return
      if (event.type === 'assistant/message') {
        const data = event.data as {
          toolCalls?: readonly { callId: string; name: string; arguments: string }[]
          blocks?: readonly unknown[]
        }
        // 先发 assistant 的图片块：客户端把它们挂到当前 assistant 气泡上；工具
        // 事件随后到达时会关闭这条 assistant 消息。老客户端忽略这个事件。
        if (data.blocks !== undefined && data.blocks.length > 0) {
          sse(response, 'assistant-blocks', { blocks: data.blocks })
        }
        // 带上 callId 与参数：客户端按 callId 配对结果，历史回放才能和实时一致。
        for (const call of data.toolCalls ?? []) {
          sse(response, 'tool', { callId: call.callId, name: call.name, arguments: call.arguments })
        }
      } else if (event.type === 'tool/result') {
        const data = event.data as {
          callId: string
          content: string
          isError?: boolean
          blocks?: readonly unknown[]
        }
        // blocks 里只有图片引用：客户端用它在工具卡里渲染缩略图，老客户端忽略。
        sse(response, 'tool-result', {
          callId: data.callId,
          content: data.content,
          isError: data.isError === true,
          ...(data.blocks === undefined ? {} : { blocks: data.blocks }),
        })
      } else if (event.type === 'present/action') {
        // 状态上屏：客户端据此在对话里长出内联块、接管聚焦块或留一行环境块。
        sse(response, 'present', event.data as unknown as Record<string, unknown>)
      } else if (event.type === 'present/failed') {
        // 失败也要到屏幕上：客户端把它显示成一行可见的失败，不静默。
        sse(response, 'present-failed', event.data as unknown as Record<string, unknown>)
      } else if (event.type === 'action/result') {
        // 模型发起的能力动作执行完了：客户端在对话里留一行执行记录。
        sse(response, 'action', event.data as unknown as Record<string, unknown>)
      } else if (event.type === 'action/failed') {
        // 动作不存在、未授权、需要用户确认或执行失败，同样是一行可见的失败。
        sse(response, 'action-failed', event.data as unknown as Record<string, unknown>)
      }
    }))
    disposers.push(active.ctx.on('agent/error', (_agent, error) => {
      if (!finished) sse(response, 'error', { message: error instanceof Error ? error.message : String(error) })
    }))

    active.agent.send({
      content: message,
      ...(blocks === undefined ? {} : { blocks }),
      ...(decision === undefined ? {} : { metadata: { [MODE_DECISION_KEY]: decision } }),
    })
    try {
      await active.agent.whenIdle()
    } catch (error) {
      if (!finished) sse(response, 'error', { message: error instanceof Error ? error.message : String(error) })
    }
    finished = true
    for (const dispose of disposers.splice(0)) dispose()
    response.off('close', onClose)
    options.approvalBroker?.denyAll()
    sse(response, 'done', { sessionId: active.sessionId })
    response.end()
    } finally {
      // 任何提前 return / send 抛错 / 写 SSE 失败都不能把会话永久留在 busy 里。
      busySessions.delete(active.sessionId)
    }
  }

  /**
   * `POST /api/attachments`：把 JSON 里的 base64 字节交给 `ctx.attachments`。
   *
   * body 里 `kind` 为 `'file'`、或省略 `kind` 且 `mediaType` 不是图片类型时按
   * 文件处理（走 `putFile()`），否则按图片处理（走 `put()`）。body 上限按图片
   * 与文件两者较大的单份上限换算成 base64 长度再加余量；附件错误按稳定 code
   * 映射成 400/413/415/507，调用方不需要解析错误文本。
   * @param request - 请求。
   * @param response - 响应。
   * @param harness - 目标会话的 harness。
   */
  const uploadAttachment = async (
    request: IncomingMessage,
    response: ServerResponse,
    harness: Harness,
  ): Promise<void> => {
    const service = harness.ctx.get('attachments')
    if (service === undefined) {
      json(response, 404, { error: 'attachments are not available in this session' })
      return
    }
    let raw: string
    try {
      raw = await bodyOf(
        request,
        Math.ceil(Math.max(service.maxBytes, service.maxFileBytes) * 4 / 3) + 64 * 1024,
      )
    } catch (error) {
      const tooLarge = error instanceof Error && /too large/i.test(error.message)
      json(response, tooLarge ? 413 : 400, {
        ...(tooLarge ? { code: 'TOO_LARGE' } : {}),
        error: error instanceof Error ? error.message : String(error),
      })
      return
    }
    let input: { mediaType: string; data: string; name?: string; file: boolean }
    try {
      const parsed = JSON.parse(raw) as {
        mediaType?: unknown
        data?: unknown
        name?: unknown
        kind?: unknown
      }
      if (typeof parsed.mediaType !== 'string' || typeof parsed.data !== 'string') {
        json(response, 400, { error: 'mediaType and data must be strings' })
        return
      }
      if (parsed.name !== undefined && typeof parsed.name !== 'string') {
        json(response, 400, { error: 'name must be a string' })
        return
      }
      if (parsed.kind !== undefined && parsed.kind !== 'image' && parsed.kind !== 'file') {
        json(response, 400, { error: 'kind must be "image" or "file"' })
        return
      }
      input = {
        mediaType: parsed.mediaType,
        data: parsed.data,
        ...(parsed.name === undefined ? {} : { name: parsed.name }),
        // 显式 kind 优先；省略时按 mediaType 是否图片类型判断。
        file: parsed.kind === 'file' || (parsed.kind === undefined && !isImageMediaType(parsed.mediaType)),
      }
    } catch (error) {
      json(response, 400, { error: error instanceof Error ? error.message : String(error) })
      return
    }
    try {
      const ref = input.file
        ? await service.putFile({
          mediaType: input.mediaType,
          data: input.data,
          name: input.name ?? 'file',
        })
        : await service.put({
          mediaType: input.mediaType,
          data: input.data,
          ...(input.name === undefined ? {} : { name: input.name }),
        })
      json(response, 200, { ref } satisfies AttachmentPayload)
    } catch (error) {
      json(response, attachmentErrorStatus(error), {
        error: error instanceof Error ? error.message : String(error),
        ...(isRecord(error) && typeof error.code === 'string' ? { code: error.code } : {}),
      })
    }
  }

  /**
   * `GET /api/attachments/<sha256>`：按内容地址读回图片或文件字节。
   *
   * 查询串 `mediaType` 给出时，非图片类型按文件读取（`readFile()`）；图片类型
   * 或没有 `mediaType` 时按允许的图片 MIME 依次 `has()`，第一个存在的即读取，
   * 因此旧客户端与图片缩略图路径不受影响。非法或缺失统一 404。内容寻址不会
   * 变化，因此响应可以标 `immutable`。
   * @param response - 响应。
   * @param url - 已解析的请求 URL。
   * @param harness - 目标会话的 harness。
   */
  const readAttachment = async (
    response: ServerResponse,
    url: URL,
    harness: Harness,
  ): Promise<void> => {
    const service = harness.ctx.get('attachments')
    if (service === undefined) {
      json(response, 404, { error: 'attachment not found' })
      return
    }
    const raw = url.pathname.slice('/api/attachments/'.length)
    let id: string
    try {
      id = decodeURIComponent(raw)
    } catch {
      json(response, 404, { error: 'attachment not found' })
      return
    }
    if (!/^[0-9a-f]{64}$/.test(id)) {
      json(response, 404, { error: 'attachment not found' })
      return
    }
    const requested = url.searchParams.get('mediaType')
    if (requested !== null && !isImageMediaType(requested)) {
      const name = url.searchParams.get('name')
      const identity = {
        id,
        mediaType: requested,
        size: 0,
        sha256: id,
        name: name === null || name === '' ? id : name,
      }
      const ref: FileAttachmentRef = { ...identity, path: service.fileLocation(identity) }
      try {
        const stored = await service.readFile(ref)
        const body = Buffer.from(stored.data, 'base64')
        response.writeHead(200, {
          'content-type': stored.mediaType,
          'content-length': body.byteLength,
          // 内容寻址：同一地址的字节永远不变。
          'cache-control': 'immutable',
        })
        response.end(body)
        return
      } catch {
        json(response, 404, { error: 'attachment not found' })
        return
      }
    }
    for (const mediaType of IMAGE_MEDIA_TYPES) {
      const ref: ImageAttachmentRef = { id, mediaType, size: 0, sha256: id }
      try {
        if (!(await service.has(ref))) continue
        const stored = await service.read(ref)
        const body = Buffer.from(stored.data, 'base64')
        response.writeHead(200, {
          'content-type': stored.mediaType,
          'content-length': body.byteLength,
          // 内容寻址：同一地址的字节永远不变。
          'cache-control': 'immutable',
        })
        response.end(body)
        return
      } catch {
        // 某个扩展名读失败时继续试其余类型；全都不行按 404 处理。
      }
    }
    json(response, 404, { error: 'attachment not found' })
  }

  return {
    async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
      let ownsDelete = false
      let ownsWrite = false
      try {
        // loopback 部署的 Host allowlist 先拦：DNS rebinding 的请求 Origin 与 Host
        // 是同一个外来域名，同源比对拦不住，只有 Host 名本身能区分。
        if (options.requireLoopbackHost === true && !isLoopbackHostHeader(request.headers.host)) {
          json(response, 403, { error: 'host not allowed' })
          return
        }
        // 跨站写请求先于鉴权拒绝：浏览器只要带了外来 Origin / Sec-Fetch-Site，
        // 无论是哪个宿主挂的 API，都不该继续往下走。缺这两个头的是 curl/SDK。
        if (isStateChangingMethod(request.method) && !isSameOriginRequest(request)) {
          json(response, 403, { error: 'cross-site request rejected' })
          return
        }
        if (!authorize(request)) {
          response.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
          response.end('unauthorized\n')
          return
        }
        const url = new URL(request.url ?? '/', 'http://localhost')
        if (deletingSessions) {
          json(response, 409, { error: 'session deletion in progress; retry after it finishes' })
          return
        }
        if (request.method === 'DELETE' && url.pathname === '/api/sessions') {
          if (busySessions.size > 0 || writesInFlight > 0 || sessionQueues.size > 0) {
            json(response, 409, { error: 'session activity is in progress; wait or stop it before deleting sessions' })
            return
          }
          deletingSessions = true
          ownsDelete = true
        } else if (isStateChangingMethod(request.method)) {
          writesInFlight += 1
          ownsWrite = true
        }
        if (request.method === 'GET' && url.pathname === '/api/session') {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          json(response, 200, {
            sessionId: harness.sessionId,
            home: harness.home,
            selection: harness.modelSelection,
            // 会话的 Agent 模式 id：模式本身不是可变状态，客户端只拿 id 展示与选择。
            mode: harness.mode.id,
            ...(options.readSessionPin === undefined ? {} : await options.readSessionPin(harness.sessionId)),
            ...budgetFields(harness),
          })
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/session/model') {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          let next: ModelSelection
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as {
              provider?: unknown
              model?: unknown
              reasoningEffort?: unknown
            }
            if (typeof parsed.provider !== 'string' || parsed.provider.trim() === '') {
              json(response, 400, { error: 'provider must be a non-empty string' })
              return
            }
            if (typeof parsed.model !== 'string' || parsed.model.trim() === '') {
              json(response, 400, { error: 'model must be a non-empty string' })
              return
            }
            if (
              parsed.reasoningEffort !== undefined
              && (typeof parsed.reasoningEffort !== 'string' || parsed.reasoningEffort.trim() === '')
            ) {
              json(response, 400, { error: 'reasoningEffort must be a non-empty string or omitted' })
              return
            }
            next = {
              provider: parsed.provider,
              model: parsed.model,
              ...(parsed.reasoningEffort === undefined ? {} : { reasoningEffort: parsed.reasoningEffort }),
            }
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          // 运行中允许切换：语义是下一次请求生效，正在执行的请求不受影响。
          try {
            json(response, 200, { selection: await harness.selectModel(next) })
          } catch (error) {
            json(response, 500, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/session/mode' && options.switchMode !== undefined) {
          // 模式切换要重建 harness；按请求的 x-session-id 找到会话，不用宿主 active。
          const requestedHarness = harnessForRequest(request, url)
          if (requestedHarness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          let mode: string
          let pin = false
          try {
            const text = (await bodyOf(request, maxBodyBytes)).trim()
            if (text === '') {
              json(response, 400, { error: 'body must be { "mode": "<id>" }' })
              return
            }
            const parsed = JSON.parse(text) as { mode?: unknown; pin?: unknown }
            if (typeof parsed.mode !== 'string' || parsed.mode.trim() === '') {
              json(response, 400, { error: 'mode must be a non-empty string' })
              return
            }
            if (parsed.pin !== undefined && typeof parsed.pin !== 'boolean') {
              json(response, 400, { error: 'pin must be a boolean or omitted' })
              return
            }
            mode = parsed.mode.trim()
            pin = parsed.pin === true
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          const switchMode = options.switchMode
          try {
            // busy 检查 + 模式切换在同一把会话锁里：聊天请求不可能在这里插进来开轮，
            // 也不会把正在跑的轮 dispose 掉。
            const result = await withSessionLock(requestedHarness.sessionId, async () => {
              if (busySessions.has(requestedHarness.sessionId)) {
                throw new SessionBusyError('agent is busy; wait for the current turn to finish before switching mode')
              }
              return await switchMode(requestedHarness.sessionId, mode, { pin })
            })
            json(response, 200, result)
          } catch (error) {
            if (error instanceof SessionBusyError) {
              json(response, 409, { error: error.message })
              return
            }
            json(response, 500, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/session/pin' && options.setSessionPin !== undefined) {
          // 固定/清除固定方式只写元数据；固定成另一种方式属于切换方式，走 /api/session/mode。
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          let mode: string | null
          try {
            const text = (await bodyOf(request, maxBodyBytes)).trim()
            if (text === '') {
              json(response, 400, { error: 'body must be { "mode": "<id>" | null }' })
              return
            }
            const parsed = JSON.parse(text) as { mode?: unknown }
            if (parsed.mode === null) {
              mode = null
            } else if (typeof parsed.mode === 'string' && parsed.mode.trim() !== '') {
              mode = parsed.mode.trim()
            } else {
              json(response, 400, { error: 'mode must be a non-empty string or null' })
              return
            }
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          try {
            json(response, 200, { sessionId: harness.sessionId, ...await options.setSessionPin(harness.sessionId, mode) })
          } catch (error) {
            // 固定成非当前方式是请求语义错误（等价于切换方式），按 400 回给调用方。
            if (error instanceof Error && /is a mode switch/.test(error.message)) {
              json(response, 400, { error: error.message })
              return
            }
            json(response, 500, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/session/route' && options.routeMode !== undefined) {
          const routedHarness = harnessForRequest(request, url)
          if (routedHarness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          let message: string
          let context: string | undefined
          try {
            const text = (await bodyOf(request, maxBodyBytes)).trim()
            if (text === '') {
              json(response, 400, { error: 'body must be { "message": "<text>" }' })
              return
            }
            const parsed = JSON.parse(text) as { message?: unknown; context?: unknown }
            if (typeof parsed.message !== 'string' || parsed.message.trim() === '') {
              json(response, 400, { error: 'message must be a non-empty string' })
              return
            }
            if (parsed.context !== undefined && typeof parsed.context !== 'string') {
              json(response, 400, { error: 'context must be a string or omitted' })
              return
            }
            message = parsed.message.trim()
            context = typeof parsed.context === 'string' && parsed.context.trim() !== ''
              ? parsed.context.slice(0, 8000)
              : undefined
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          try {
            // 路由是一次不写会话记录的模型判定；它不占用这一轮，所以别的会话在跑
            // 也不该挡住新会话的第一句话。锁仍然要拿：换模式可能正在换 harness。
            const routed = await withSessionLock(
              routedHarness.sessionId,
              async () => await options.routeMode!(routedHarness.sessionId, message, context),
            )
            if (routed === undefined) {
              // 固定了方式就没有判定；当前方式由 `/api/session` 说，不在这里重复。
              json(response, 409, { error: 'session mode is pinned; this message was not routed' })
              return
            }
            if (typeof routed.mode !== 'string' || routed.mode.trim() === '') {
              json(response, 500, { error: 'mode router returned an empty mode' })
              return
            }
            json(response, 200, {
              mode: routed.mode,
              ...(typeof routed.reason === 'string' && routed.reason !== '' ? { reason: routed.reason } : {}),
            })
          } catch (error) {
            json(response, 500, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/session/budget') {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          let next: SessionBudget | undefined
          try {
            const text = (await bodyOf(request, maxBodyBytes)).trim()
            if (text === '') {
              json(response, 400, { error: 'body must be { "budget": { ... } } or { "budget": null }' })
              return
            }
            const parsed = JSON.parse(text) as { budget?: unknown }
            if (parsed.budget === undefined) {
              json(response, 400, { error: 'budget is required (an object to set, or null to clear)' })
              return
            }
            // null 表示清除预算；对象必须先过形状校验，避免先切换状态再报错。
            next = parsed.budget === null ? undefined : normalizeSessionBudget(parsed.budget)
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          try {
            const budget = await harness.setBudget(next)
            json(response, 200, {
              sessionId: harness.sessionId,
              ...(budget === undefined ? {} : { budget }),
              usage: harness.budgetUsage,
            })
          } catch (error) {
            json(response, 500, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/session/queue') {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          json(response, 200, { sessionId: harness.sessionId, queue: harness.queuedMessages() })
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/session/queue') {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          let parsed: unknown
          try {
            parsed = JSON.parse(await bodyOf(request, maxBodyBytes))
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          if (!isRecord(parsed) || typeof parsed.message !== 'string' || parsed.message.trim() === '') {
            json(response, 400, { error: 'message must be a non-empty string' })
            return
          }
          let text: string
          try {
            text = await expandUserText(parsed.message)
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          try {
            json(response, 200, { queued: harness.queueMessage(text) })
          } catch (error) {
            json(response, 500, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'DELETE' && url.pathname.startsWith('/api/session/queue/')) {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          const id = decodePathSegment(url.pathname.slice('/api/session/queue/'.length))
          if (id === undefined) {
            json(response, 404, { error: 'queued message not found' })
            return
          }
          if (!harness.removeQueuedMessage(id)) {
            json(response, 404, { error: 'queued message not found or already started' })
            return
          }
          json(response, 200, { removed: true, id })
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/session/steer') {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          let parsed: unknown
          try {
            parsed = JSON.parse(await bodyOf(request, maxBodyBytes))
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          if (!isRecord(parsed) || typeof parsed.message !== 'string' || parsed.message.trim() === '') {
            json(response, 400, { error: 'message must be a non-empty string' })
            return
          }
          let text: string
          try {
            text = await expandUserText(parsed.message)
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          try {
            const injected = await harness.steerMessage(text)
            if (!injected) {
              json(response, 409, { error: 'session has no running turn; steer only injects into the current turn, use the queue for a new turn' })
              return
            }
            json(response, 200, { injected: true, sessionId: harness.sessionId })
          } catch (error) {
            json(response, 500, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/session/fork') {
          if (options.forkSession === undefined) {
            json(response, 501, { error: 'forking is not available in this host' })
            return
          }
          let parsed: unknown
          try {
            parsed = JSON.parse(await bodyOf(request, maxBodyBytes))
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          if (!isRecord(parsed) || typeof parsed.sessionId !== 'string' || parsed.sessionId.trim() === '') {
            json(response, 400, { error: 'sessionId must be a non-empty string' })
            return
          }
          let atSeq: number | undefined
          if (parsed.atSeq !== undefined) {
            if (typeof parsed.atSeq !== 'number' || !Number.isInteger(parsed.atSeq) || parsed.atSeq < 0) {
              json(response, 400, { error: 'atSeq must be a non-negative integer' })
              return
            }
            atSeq = parsed.atSeq
          }
          try {
            const forked = await options.forkSession({
              sessionId: parsed.sessionId,
              ...(atSeq === undefined ? {} : { atSeq }),
            })
            json(response, 200, {
              sessionId: forked,
              forkedFrom: parsed.sessionId,
              ...(atSeq === undefined ? {} : { atSeq }),
            })
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            if (error instanceof RangeError || /invalid session id|atSeq must be|accepts either/.test(message)) {
              json(response, 400, { error: message })
            } else if (/ENOENT|no such session|not found/i.test(message)) {
              json(response, 404, { error: message })
            } else {
              json(response, 500, { error: message })
            }
          }
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/jobs') {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          const service = harness.ctx.get('jobs') as JobServiceLike | undefined
          const live = (service?.list(harness.sessionId) ?? []).map((view) => jobRowOf(view))
          const history = historyJobRows(harness.record.events())
          json(response, 200, {
            schemaVersion: 1,
            available: service !== undefined,
            jobs: mergeJobRows(live, history),
          } satisfies JobsPayload)
          return
        }
        if (request.method === 'GET' && url.pathname.startsWith('/api/jobs/') && url.pathname.endsWith('/output')) {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          const id = decodeJobId(url.pathname, '/output')
          if (id === undefined) {
            json(response, 404, { error: 'job not found' })
            return
          }
          const rawOffset = url.searchParams.get('offset')
          const offset = rawOffset === null ? 0 : Number(rawOffset)
          if (!Number.isInteger(offset) || offset < 0) {
            json(response, 400, { error: 'offset must be a non-negative integer' })
            return
          }
          const service = harness.ctx.get('jobs') as JobServiceLike | undefined
          const view = service?.get(id, harness.sessionId)
          if (service !== undefined && view !== undefined) {
            const read = service.readAt(id, harness.sessionId, offset)
            json(response, 200, {
              id,
              status: read.job.status,
              live: true,
              output: read.output,
              from: read.from,
              nextOffset: read.nextOffset,
              lostBytes: read.lostBytes,
              outputBytes: read.job.outputBytes,
            } satisfies JobOutputPayload)
            return
          }
          const history = historyJobRows(harness.record.events()).get(id)
          if (history === undefined) {
            json(response, 404, { error: 'job not found' })
            return
          }
          // 输出环只在内存里：历史任务没有可观察的输出，明确报告而不是给假内容。
          json(response, 200, {
            id,
            status: history.status,
            live: false,
            output: '',
            from: 0,
            nextOffset: 0,
            lostBytes: 0,
            outputBytes: history.outputBytes ?? 0,
            unavailable: true,
            reason: 'output is retained only in memory; no live job record exists. Programmatic callers should rely on the session record for lifecycle facts.',
          } satisfies JobOutputPayload)
          return
        }
        if (request.method === 'POST' && url.pathname.startsWith('/api/jobs/') && url.pathname.endsWith('/kill')) {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          const id = decodeJobId(url.pathname, '/kill')
          if (id === undefined) {
            json(response, 404, { error: 'job not found' })
            return
          }
          const service = harness.ctx.get('jobs') as JobServiceLike | undefined
          const view = service?.get(id, harness.sessionId)
          if (service === undefined || view === undefined) {
            const history = historyJobRows(harness.record.events()).get(id)
            if (history === undefined) {
              json(response, 404, { error: 'job not found' })
              return
            }
            json(response, 409, { error: 'job is not running in this process' })
            return
          }
          if (view.status !== 'running' && view.status !== 'stopping') {
            json(response, 200, { outcome: 'already-finished', job: jobRowOf(view) } satisfies JobKillPayload)
            return
          }
          try {
            const killed = await service.kill(id, harness.sessionId, 'cancelled by the user')
            json(response, 200, { outcome: 'requested', job: jobRowOf(killed) } satisfies JobKillPayload)
          } catch (error) {
            json(response, 404, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/tasks') {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          const service = harness.ctx.get('tasks') as TaskServiceLike | undefined
          const owner = requestedSession(request, url) ?? harness.sessionId
          const tasks = service === undefined ? [] : await service.list(owner)
          json(response, 200, {
            schemaVersion: 1,
            available: service !== undefined,
            tasks: tasks.map(taskRowOf),
          } satisfies TasksPayload)
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/tasks') {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          const service = harness.ctx.get('tasks') as TaskServiceLike | undefined
          if (service === undefined) {
            json(response, 501, { error: 'tasks are not available in this harness' })
            return
          }
          let title: string
          let instruction: string
          let kind: string | undefined
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as {
              title?: unknown
              instruction?: unknown
              kind?: unknown
            }
            if (typeof parsed.title !== 'string' || typeof parsed.instruction !== 'string') {
              json(response, 400, { error: 'title and instruction must be strings' })
              return
            }
            if (parsed.kind !== undefined && typeof parsed.kind !== 'string') {
              json(response, 400, { error: 'kind must be a string' })
              return
            }
            title = parsed.title
            instruction = parsed.instruction
            kind = parsed.kind as string | undefined
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          try {
            const task = await service.create({
              title,
              instruction,
              ...(kind === undefined ? {} : { kind }),
              owner: requestedSession(request, url) ?? harness.sessionId,
            })
            json(response, 200, { task: taskRowOf(task) })
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (
          request.method === 'POST'
          && url.pathname.startsWith('/api/tasks/')
          && (url.pathname.endsWith('/start') || url.pathname.endsWith('/retry') || url.pathname.endsWith('/cancel'))
        ) {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          const service = harness.ctx.get('tasks') as TaskServiceLike | undefined
          if (service === undefined) {
            json(response, 501, { error: 'tasks are not available in this harness' })
            return
          }
          const action = url.pathname.endsWith('/start')
            ? 'start'
            : url.pathname.endsWith('/retry') ? 'retry' : 'cancel'
          const id = decodeTaskId(url.pathname, `/${action}`)
          if (id === undefined) {
            json(response, 404, { error: 'task not found' })
            return
          }
          const owner = requestedSession(request, url) ?? harness.sessionId
          try {
            const task = action === 'cancel'
              ? await service.cancel(id, owner)
              : await service[action](id, owner)
            json(response, 200, { task: taskRowOf(task) })
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            json(response, /unknown (or not visible )?task/.test(message) ? 404 : 409, { error: message })
          }
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/turns') {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          json(response, 200, { turns: projectTurns(harness.record.events()) })
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/status' && options.status !== undefined) {
          // 宿主给的载荷之外补当前会话的预算与已用量；没设预算时不加字段（旧形状）。
          const harness = harnessForRequest(request, url) ?? getHarness()
          json(response, 200, { ...options.status(), ...budgetFields(harness) })
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/models' && options.models !== undefined) {
          json(response, 200, await options.models())
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/llm' && options.readLlmConfig !== undefined) {
          json(response, 200, await options.readLlmConfig())
          return
        }
        if (request.method === 'PUT' && url.pathname === '/api/llm' && options.saveLlmConfig !== undefined) {
          let update: LlmConfigUpdate
          try {
            update = parseLlmConfigUpdate(JSON.parse(await bodyOf(request, maxBodyBytes)) as unknown)
          } catch (error) {
            json(response, error instanceof LlmConfigError ? error.status : 400, {
              error: error instanceof Error ? error.message : String(error),
            })
            return
          }
          try {
            json(response, 200, await options.saveLlmConfig(update))
          } catch (error) {
            // 宿主抛 LlmConfigError 时用它给的状态码；其它异常是没料到的内部失败。
            json(response, error instanceof LlmConfigError ? error.status : 500, {
              error: error instanceof Error ? error.message : String(error),
            })
          }
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/usage' && options.usage !== undefined) {
          json(response, 200, options.usage())
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/commands' && options.commands !== undefined) {
          json(response, 200, await options.commands())
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/notes' && options.readNotes !== undefined) {
          try {
            json(response, 200, await options.readNotes())
          } catch (error) {
            json(response, 500, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/notes' && options.addNote !== undefined) {
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { text?: unknown }
            if (typeof parsed.text !== 'string' || parsed.text.trim() === '') {
              json(response, 400, { error: 'text must be a non-empty string' })
              return
            }
            json(response, 200, await options.addNote(parsed.text))
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/history') {
          // 轮次按会话寻址：带 `x-session-id` / `?sessionId` 时只读那个已打开的
          // 会话，没指定时读当前会话。每轮带 `events`（该轮的原始 record 事件
          // 切片），客户端靠它重放工具卡、错误与 usage。
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          json(response, 200, { turns: projectTurns(harness.record.events()) })
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/tree' && options.tree !== undefined) {
          try {
            json(response, 200, await options.tree(url.searchParams.get('path') ?? ''))
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/file' && options.file !== undefined) {
          try {
            json(response, 200, await options.file(url.searchParams.get('path') ?? ''))
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/sessions/search' && options.searchSessions !== undefined) {
          const query = url.searchParams.get('q') ?? ''
          if (query.trim() === '') {
            json(response, 400, { error: 'q must be a non-empty string' })
            return
          }
          const rawLimit = url.searchParams.get('limit')
          let limit: number | undefined
          if (rawLimit !== null) {
            limit = Number(rawLimit)
            if (!Number.isInteger(limit) || limit <= 0) {
              json(response, 400, { error: 'limit must be a positive integer' })
              return
            }
          }
          try {
            json(response, 200, {
              query,
              ...(limit === undefined ? {} : { limit }),
              results: await options.searchSessions(query, limit === undefined ? {} : { limit }),
            })
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/trace' && options.trace !== undefined) {
          const requested = url.searchParams.get('sessionId')
          if (requested !== null && requested.trim() === '') {
            json(response, 400, { error: 'sessionId must be a non-empty string when present' })
            return
          }
          const sessionId = requested ?? getHarness().sessionId
          try {
            const trace = await options.trace(sessionId)
            if (trace === undefined) {
              json(response, 404, { error: `session "${sessionId}" not found` })
              return
            }
            json(response, 200, trace)
          } catch (error) {
            json(response, 500, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'GET' && url.pathname.startsWith('/api/record-views/') && options.recordView !== undefined) {
          let name: string
          try {
            name = decodeURIComponent(url.pathname.slice('/api/record-views/'.length))
          } catch {
            json(response, 400, { error: 'record view name is not valid URL encoding' })
            return
          }
          if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
            json(response, 400, { error: 'record view name must match [A-Za-z0-9][A-Za-z0-9._-]*' })
            return
          }
          const requested = url.searchParams.get('sessionId')
          if (requested !== null && requested.trim() === '') {
            json(response, 400, { error: 'sessionId must be a non-empty string when present' })
            return
          }
          const args: Record<string, string> = {}
          for (const [key, value] of url.searchParams) {
            if (key !== 'sessionId') args[key] = value
          }
          try {
            const result = await options.recordView(name, requested ?? getHarness().sessionId, args)
            if (result === undefined) {
              json(response, 404, { error: `record view "${name}" or session "${requested ?? getHarness().sessionId}" not found` })
              return
            }
            json(response, 200, result)
          } catch (error) {
            json(response, 500, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'POST' && url.pathname.startsWith('/api/record-actions/') && options.recordAction !== undefined) {
          let name: string
          let args: unknown
          const sessionId = url.searchParams.get('sessionId')
          try {
            name = decodeURIComponent(url.pathname.slice('/api/record-actions/'.length))
            if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error('Invalid record action name')
            if (sessionId === null || sessionId.trim() === '') throw new Error('sessionId is required')
            args = JSON.parse(await bodyOf(request, maxBodyBytes))
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          const controller = new AbortController()
          const onClose = () => controller.abort()
          response.once('close', onClose)
          try {
            const result = await options.recordAction(name, sessionId, args, controller.signal)
            if (controller.signal.aborted) return
            if (result === undefined) json(response, 404, { error: `record action "${name}" or session "${sessionId}" not found` })
            else json(response, 200, result)
          } catch (error) {
            if (!controller.signal.aborted) json(response, 500, { error: error instanceof Error ? error.message : String(error) })
          } finally {
            response.off('close', onClose)
          }
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/sessions' && options.listSessions !== undefined) {
          json(response, 200, { sessions: await options.listSessions() })
          return
        }
        if (request.method === 'DELETE' && url.pathname === '/api/sessions' && options.deleteSessions !== undefined) {
          let ids: string[]
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { ids?: unknown }
            if (!Array.isArray(parsed.ids) || parsed.ids.length === 0 || parsed.ids.some(
              (id) => typeof id !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(id) || id.includes('..'),
            ) || new Set(parsed.ids).size !== parsed.ids.length) {
              throw new Error('ids must be a non-empty array of unique session ids')
            }
            ids = parsed.ids
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          const result = await options.deleteSessions(ids)
          json(response, 200, { ...result, removed: result.deleted.length })
          return
        }
        if (request.method === 'PATCH' && url.pathname === '/api/sessions/metadata' && options.updateSessionMetadata !== undefined) {
          let input: { id: string; title?: string; pinned?: boolean }
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { id?: unknown; title?: unknown; pinned?: unknown }
            if (typeof parsed.id !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(parsed.id) || parsed.id.includes('..')
              || (parsed.title !== undefined && (typeof parsed.title !== 'string' || parsed.title.trim() === ''))
              || (parsed.pinned !== undefined && typeof parsed.pinned !== 'boolean')
              || (parsed.title === undefined && parsed.pinned === undefined)) throw new Error('invalid session metadata')
            input = { id: parsed.id, ...(typeof parsed.title === 'string' ? { title: parsed.title.trim() } : {}), ...(typeof parsed.pinned === 'boolean' ? { pinned: parsed.pinned } : {}) }
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          const { id, ...patch } = input
          await withSessionLock(id, async () => {
            if (busySessions.has(id)) {
              json(response, 409, { error: 'session is running' })
              return
            }
            json(response, 200, await options.updateSessionMetadata!(id, patch))
          })
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/modes' && options.listModes !== undefined) {
          json(response, 200, { modes: await options.listModes() })
          return
        }
        if (request.method === 'GET' && url.pathname.startsWith('/api/modes/') && options.readMode !== undefined) {
          const id = decodePathSegment(url.pathname.slice('/api/modes/'.length))
          if (id === undefined) {
            json(response, 400, { error: 'mode id must be a single path segment' })
            return
          }
          // 正文由宿主实现；未知 id 是 404，文件坏了是 500（不静默当成不存在）。
          const detail = await options.readMode(id)
          if (detail === undefined) {
            json(response, 404, { error: `mode "${id}" not found` })
            return
          }
          json(response, 200, detail)
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/modes/validate' && options.validateMode !== undefined) {
          let id: string
          let content: string
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { id?: unknown; content?: unknown }
            if (typeof parsed.id !== 'string' || parsed.id.trim() === '') {
              json(response, 400, { ok: false, error: 'id must be a non-empty string' })
              return
            }
            if (typeof parsed.content !== 'string') {
              json(response, 400, { ok: false, error: 'content must be a string' })
              return
            }
            id = parsed.id
            content = parsed.content
          } catch (error) {
            json(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
            return
          }
          try {
            json(response, 200, { ok: true, mode: options.validateMode(id, content) })
          } catch (error) {
            json(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/modes' && options.saveMode !== undefined) {
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { id?: unknown; content?: unknown }
            if (typeof parsed.id !== 'string' || parsed.id.trim() === '') {
              json(response, 400, { error: 'id must be a non-empty string' })
              return
            }
            if (typeof parsed.content !== 'string') {
              json(response, 400, { error: 'content must be a string' })
              return
            }
            json(response, 200, { mode: await options.saveMode(parsed.id, parsed.content) })
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'DELETE' && url.pathname.startsWith('/api/modes/') && options.deleteMode !== undefined) {
          const id = decodePathSegment(url.pathname.slice('/api/modes/'.length))
          if (id === undefined) {
            json(response, 400, { error: 'mode id must be a single path segment' })
            return
          }
          json(response, 200, { deleted: await options.deleteMode(id) })
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/subagents' && options.listSubagents !== undefined) {
          json(response, 200, { subagents: options.listSubagents() })
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/subagents/stop' && options.stopSubagent !== undefined) {
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { childId?: unknown }
            if (typeof parsed.childId !== 'string' || parsed.childId.length === 0) {
              json(response, 400, { error: 'childId must be a non-empty string' })
              return
            }
            json(response, 200, { stopped: await options.stopSubagent(parsed.childId) })
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/plugins' && options.listPlugins !== undefined) {
          json(response, 200, { plugins: options.listPlugins() })
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/plugins/reload' && options.reloadPlugin !== undefined) {
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { name?: unknown }
            if (typeof parsed.name !== 'string' || parsed.name.length === 0) {
              json(response, 400, { error: 'name must be a non-empty string' })
              return
            }
            json(response, 200, { plugin: await options.reloadPlugin(parsed.name) })
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/plugins/disable' && options.disablePlugin !== undefined) {
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { name?: unknown }
            if (typeof parsed.name !== 'string' || parsed.name.length === 0) {
              json(response, 400, { error: 'name must be a non-empty string' })
              return
            }
            json(response, 200, { plugin: await options.disablePlugin(parsed.name) })
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/plugins/enable' && options.enablePlugin !== undefined) {
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { name?: unknown }
            if (typeof parsed.name !== 'string' || parsed.name.length === 0) {
              json(response, 400, { error: 'name must be a non-empty string' })
              return
            }
            json(response, 200, { plugin: await options.enablePlugin(parsed.name) })
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (
          request.method === 'POST'
          && url.pathname === '/api/plugins/install'
          && (options.installPlugin !== undefined || options.installPluginSpec !== undefined)
        ) {
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { path?: unknown; spec?: unknown }
            const hasPath = parsed.path !== undefined
            const hasSpec = parsed.spec !== undefined
            if (hasPath === hasSpec) {
              json(response, 400, { error: 'provide exactly one of path or spec' })
              return
            }
            if (hasPath) {
              if (options.installPlugin === undefined) {
                json(response, 400, { error: 'path install is not available' })
                return
              }
              if (typeof parsed.path !== 'string' || parsed.path.trim() === '') {
                json(response, 400, { error: 'path must be a non-empty string' })
                return
              }
              json(response, 200, { plugin: await options.installPlugin(parsed.path) })
              return
            }
            if (options.installPluginSpec === undefined) {
              json(response, 400, { error: 'registry install is not available' })
              return
            }
            if (typeof parsed.spec !== 'string' || parsed.spec.trim() === '') {
              json(response, 400, { error: 'spec must be a non-empty string' })
              return
            }
            json(response, 200, { plugin: await options.installPluginSpec(parsed.spec) })
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/plugins/remove' && options.removePlugin !== undefined) {
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { name?: unknown }
            if (typeof parsed.name !== 'string' || parsed.name.trim() === '') {
              json(response, 400, { error: 'name must be a non-empty string' })
              return
            }
            json(response, 200, { removed: await options.removePlugin(parsed.name) })
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/session' && options.switchSession !== undefined) {
          if (busySessions.has(getHarness().sessionId)) {
            json(response, 409, { error: 'agent is busy' })
            return
          }
          let sessionId: string | undefined
          let mode: string | undefined
          let budget: SessionBudget | null | undefined
          try {
            const text = (await bodyOf(request, maxBodyBytes)).trim()
            if (text.length > 0) {
              const parsed = JSON.parse(text) as { sessionId?: unknown; mode?: unknown; budget?: unknown }
              if (parsed.sessionId !== undefined && typeof parsed.sessionId !== 'string') {
                json(response, 400, { error: 'sessionId must be a string' })
                return
              }
              // `POST /api/session` 的 mode 仍只用于创建/恢复；给已打开的会话换模式走 `/api/session/mode`。
              if (parsed.mode !== undefined && (typeof parsed.mode !== 'string' || parsed.mode.trim() === '')) {
                json(response, 400, { error: 'mode must be a non-empty string' })
                return
              }
              if (parsed.budget !== undefined) {
                // 切换前先校验预算：坏预算不能先把会话切走再报错。
                budget = parsed.budget === null ? null : normalizeSessionBudget(parsed.budget)
              }
              sessionId = parsed.sessionId as string | undefined
              mode = parsed.mode as string | undefined
            }
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          let switched: { sessionId: string }
          try {
            switched = await options.switchSession({
              ...(sessionId === undefined ? {} : { sessionId }),
              ...(mode === undefined ? {} : { mode }),
            })
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          if (budget === undefined) {
            json(response, 200, switched)
            return
          }
          // 创建/切换时可以顺带设置预算：落在新会话头上，之后 resume 仍生效。
          try {
            const applied = await getHarness().setBudget(budget === null ? undefined : budget)
            json(response, 200, {
              ...switched,
              ...(applied === undefined ? {} : { budget: applied }),
              usage: getHarness().budgetUsage,
            })
          } catch (error) {
            json(response, 500, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/health') {
          json(response, 200, { ok: true })
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/compact') {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          // 一轮正在经 SSE 流式执行时也不接手动压缩：agent 不是空闲态，压缩服务
          // 自己也会判 busy；这里先挡掉，免得与正在发送的轮抢同一份 record。
          if (busySessions.has(harness.sessionId)) {
            json(response, 409, { outcome: 'busy', reason: 'agent-not-idle' })
            return
          }
          let outcome: CompactNowOutcome
          try {
            outcome = await harness.compactNow()
          } catch (error) {
            if (error instanceof CompactionError) {
              json(response, compactionStatusOf(error.code), {
                error: error.message,
                code: error.code,
              })
              return
            }
            throw error
          }
          if (outcome.outcome === 'busy') {
            json(response, 409, outcome)
            return
          }
          json(response, 200, outcome)
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/approvals' && options.approvalBroker !== undefined) {
          // 提示只在发起时推一次；刷新或换客户端后靠这里补齐，否则那一轮会一直
          // 卡在等审批，直到两分钟超时被拒。
          const sessionId = requestedSession(request, url)
          const approvals = options.approvalBroker.pending().filter((prompt) =>
            prompt.sessionId === undefined || prompt.sessionId === sessionId)
          json(response, 200, { approvals })
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/approval' && options.approvalBroker !== undefined) {
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { id?: unknown; allow?: unknown }
            if (typeof parsed.id !== 'string' || typeof parsed.allow !== 'boolean') {
              json(response, 400, { error: 'id must be a string and allow must be a boolean' })
              return
            }
            // 会话绑定：挂起项标了会话时，回应必须带同一会话（header 或 query）。
            json(response, 200, {
              resolved: options.approvalBroker.resolve(parsed.id, parsed.allow, requestedSession(request, url)),
            })
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/attachments') {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          await uploadAttachment(request, response, harness)
          return
        }
        if (request.method === 'GET' && url.pathname.startsWith('/api/attachments/')) {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          await readAttachment(response, url, harness)
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/chat') {
          await chat(request, response, url)
          return
        }
        json(response, 404, { error: 'not found' })
      } catch (error) {
        if (!response.headersSent) {
          json(response, 500, { error: error instanceof Error ? error.message : String(error) })
        } else {
          response.end()
        }
      } finally {
        if (ownsDelete) deletingSessions = false
        if (ownsWrite) writesInFlight -= 1
      }
    },
  }
}

