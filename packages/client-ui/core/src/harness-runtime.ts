import {
  LiveRunReducer,
  actionEventOf,
  actionFailedEventOf,
  isHistoryTurn,
  judgeEventOf,
  presentEventOf,
  runsFromTurns,
  titleFromTurns,
} from './harness-session'
import type { PageEvent, RunView } from './harness-session'
import { attachmentsFromBlocks, chatBlocksFromComposer } from './attachments'
import { MODE_CAPABILITY_IDS } from './types'
import type { Attachment, FileAttachmentRef, ImageAttachmentRef } from './types'
import type {
  ModeCapabilities,
  ModeContract,
  ModeDetail,
  ModeOrganization,
  ModeSequencePhase,
  ModeSummary,
  ModeValidation,
} from './types'

// 当前后端只提供一套 `/api`：会话承载多轮对话，运行（run）由客户端在内存里
// 记录。SSE 直接翻译成页面事件，写入内存 RunView；store 与组件只读页面模型。
const basePath = '/api'

/** 页面 URL 上的 token；带 token 打开时所有请求都附 Bearer 头。 */
const token = new URLSearchParams(location.search).get('token')

/** 服务端当前会话；会话路由通过 `x-session-id` 头指向它。 */
let currentSessionId: string | null = null

/** `/api/status` 报告的工作目录；后端只有一个本地工作区。 */
let cachedCwd: string | null = null

/** `/api/models` 的默认模型；历史轮次没有模型字段，用这个补。 */
let defaultModel = ''

function headersOf(options?: RequestInit): Headers {
  const headers = new Headers(options?.headers ?? {})
  if (token !== null) headers.set('authorization', 'Bearer ' + token)
  // 显式带 x-session-id 的调用（探测/指定会话）优先；其余跟随当前会话。
  if (currentSessionId !== null && !headers.has('x-session-id')) {
    headers.set('x-session-id', currentSessionId)
  }
  return headers
}

function errorText(body: unknown, fallback: string): string {
  return body !== null && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
    ? (body as { error: string }).error
    : fallback
}

/** 请求失败；保留 HTTP 状态，调用方才能区分“会话未打开”（404）与真错误。 */
class RequestError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'RequestError'
    this.status = status
  }
}

export async function request<T>(path: string, options?: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(basePath + path, {
      ...options,
      headers: headersOf(options),
      cache: 'no-store',
    })
  } catch (error) {
    if (options?.signal?.aborted === true) throw error
    throw new Error('无法连接本地 Harness 服务。请检查服务是否启动。')
  }
  const body = response.headers.get('content-type')?.includes('application/json')
    ? await response.json().catch(() => null)
    : null
  if (!response.ok) {
    if (response.status === 401) throw new RequestError('鉴权失败：请通过带 token 的地址打开工作台。', 401)
    throw new RequestError(
      errorText(body, `本地 Harness 服务返回 HTTP ${response.status}。`),
      response.status,
    )
  }
  if (body === null) throw new Error('本地 Harness 服务返回了无法解析的响应。')
  return body as T
}

/** 当前后端唯一的工作区：服务进程的 cwd。 */
export type Workspace = { id: string; path: string }

/** 会话 token 预算（服务端 `/api/status` 的形状；未设置预算时省略）。 */
export type SessionBudgetStatus = {
  maxInputTokens?: number
  maxOutputTokens?: number
  maxTotalTokens?: number
}

/** 会话累计 token 用量；未设置预算时 `/api/status` 不报告。 */
export type SessionUsageStatus = {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
}

type StatusPayload = {
  schemaVersion?: number
  sessionId?: string
  home?: string
  cwd?: string
  model?: string
  provider?: string
  accepting?: boolean
  closing?: boolean
  storageHealthy?: boolean
  budget?: SessionBudgetStatus
  usage?: SessionUsageStatus
}

export type ServiceStatus =
  | {
      kind: 'connected'
      model: string
      provider: string
      accepting: boolean
      closing: boolean
      /** 宿主没有探测存储健康时省略；不要用常量冒充。 */
      storageHealthy?: boolean
      /** 当前会话预算；宿主没有设置预算时省略。 */
      budget?: SessionBudgetStatus
      /** 当前会话累计用量；宿主没有设置预算时省略。 */
      usage?: SessionUsageStatus
    }
  | { kind: 'unauthorized' | 'disconnected' | 'invalid' }

export async function readHarnessServiceStatus(signal: AbortSignal): Promise<ServiceStatus> {
  let response: Response
  try {
    response = await fetch(basePath + '/status', { cache: 'no-store', headers: headersOf(), signal })
  } catch (error) {
    if (signal.aborted) throw error
    return { kind: 'disconnected' }
  }
  if (response.status === 401) return { kind: 'unauthorized' }
  if (response.status >= 500) return { kind: 'disconnected' }
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
    return { kind: 'invalid' }
  }
  const body = (await response.json().catch(() => null)) as StatusPayload | null
  if (body?.schemaVersion !== 1 || typeof body.model !== 'string' ||
      typeof body.accepting !== 'boolean' || typeof body.closing !== 'boolean') {
    return { kind: 'invalid' }
  }
  if (typeof body.sessionId === 'string' && body.sessionId !== '') currentSessionId = body.sessionId
  const cwd = typeof body.cwd === 'string' ? body.cwd : typeof body.home === 'string' ? body.home : null
  if (cwd !== null && cwd !== '') cachedCwd = cwd
  defaultModel = body.model
  return {
    kind: 'connected',
    model: body.model,
    provider: typeof body.provider === 'string' ? body.provider : '',
    accepting: body.accepting,
    closing: body.closing,
    ...(typeof body.storageHealthy === 'boolean' ? { storageHealthy: body.storageHealthy } : {}),
    ...(isStatusBudget(body.budget) ? { budget: body.budget } : {}),
    ...(isStatusUsage(body.usage) ? { usage: body.usage } : {}),
  }
}

/**
 * 判断服务端返回的预算形状是否可展示。
 * @param value - `/api/status` 的 budget 字段。
 * @returns 至少有一个合法数字字段时为 true。
 */
function isStatusBudget(value: unknown): value is SessionBudgetStatus {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.maxTotalTokens === 'number'
    && (record.maxInputTokens === undefined || typeof record.maxInputTokens === 'number')
    && (record.maxOutputTokens === undefined || typeof record.maxOutputTokens === 'number')
}

/**
 * 判断服务端返回的累计用量形状是否可展示。
 * @param value - `/api/status` 的 usage 字段。
 * @returns 三个 token 数字都存在时为 true。
 */
function isStatusUsage(value: unknown): value is SessionUsageStatus {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.inputTokens === 'number'
    && typeof record.outputTokens === 'number'
    && typeof record.totalTokens === 'number'
}

/**
 * 当前会话的预算与累计用量；两项都可能缺省（没有预算 / 宿主未报告）。
 */
export interface SessionBudgetView {
  /** 当前会话预算；未设置时省略。 */
  readonly budget?: SessionBudgetStatus
  /** 会话累计 token 用量；宿主未报告时省略。 */
  readonly usage?: SessionUsageStatus
}

/** 视图以查询参数指定会话，返回值的形状由注册视图的插件定义。 */
export function readRecordView(sessionId: string, name: string, signal?: AbortSignal): Promise<unknown> {
  const path = `/record-views/${encodeURIComponent(name)}?sessionId=${encodeURIComponent(sessionId)}`
  return request(path, { signal, headers: { 'x-session-id': sessionId } })
}

/** 预算和用量只读写指定的已打开会话。空请求头会让服务端把操作落到其他会话。 */
async function sessionRequest<T extends { sessionId?: unknown }>(
  sessionId: string,
  path: string,
  options: RequestInit,
): Promise<T> {
  if (sessionId.trim() === '') throw new Error('请先打开会话。')
  const headers = new Headers(options.headers)
  headers.set('x-session-id', sessionId)
  const body = await request<T>(path, { ...options, headers })
  if (body.sessionId !== sessionId) throw new Error(`宿主返回的会话与请求的 ${sessionId} 不一致。`)
  return body
}

type SessionBudgetResponse = { sessionId?: unknown; budget?: unknown; usage?: unknown }

/** 把会话头或预算回执规整成可展示的视图。 */
function budgetViewOf(body: SessionBudgetResponse): SessionBudgetView {
  return {
    ...(isStatusBudget(body.budget) ? { budget: body.budget } : {}),
    ...(isStatusUsage(body.usage) ? { usage: body.usage } : {}),
  }
}

/**
 * 读指定会话的预算与累计用量（`GET /api/session`）。
 * @param sessionId - 已打开的会话 id。
 * @param signal - 取消信号。
 * @returns 预算视图。
 */
export async function readSessionBudget(sessionId: string, signal?: AbortSignal): Promise<SessionBudgetView> {
  const body = await sessionRequest<SessionBudgetResponse>(sessionId, '/session', { signal })
  return budgetViewOf(body)
}

/**
 * 设置或清除指定会话预算（`POST /api/session/budget`）。
 *
 * 失败时抛错，调用方保留旧视图；`null` 表示清除。
 * @param sessionId - 已打开的会话 id。
 * @param budget - 预算对象或 null。
 * @returns 保存后的预算视图。
 */
export async function writeSessionBudget(sessionId: string, budget: SessionBudgetStatus | null): Promise<SessionBudgetView> {
  const body = await sessionRequest<SessionBudgetResponse>(sessionId, '/session/budget', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ budget }),
  })
  return budgetViewOf(body)
}
export async function bindHarnessWorkspace(id: string, path: string): Promise<Workspace> {
  // 当前后端没有 projects 概念：工作区就是服务进程的 cwd，绑定只保留调用方给的名字。
  return { id, path }
}

let workspaceCache: Workspace[] | null = null

export async function listHarnessWorkspaces(signal: AbortSignal): Promise<Workspace[]> {
  if (workspaceCache !== null) return workspaceCache
  const status = await request<StatusPayload>('/status', { signal })
  const path = typeof status.cwd === 'string' ? status.cwd
    : typeof status.home === 'string' ? status.home
      : cachedCwd ?? ''
  const workspaces = [{ id: 'local', path }]
  if (path !== '') workspaceCache = workspaces
  return workspaces
}

/** `GET /api/tree` 的一层目录。 */
export type WorkspaceDirectory = {
  entries: { name: string; path: string; directory: boolean; link: boolean }[]
  truncated: boolean
}

export function readHarnessDirectory(_workspaceId: string, path: string, signal: AbortSignal) {
  const params = new URLSearchParams({ path })
  return request<WorkspaceDirectory>(`/tree?${params}`, { signal })
}

export function readHarnessFile(_workspaceId: string, path: string, signal: AbortSignal) {
  const params = new URLSearchParams({ path })
  return request<{ text: string }>(`/file?${params}`, { signal })
}

/** `GET /api/models` 里一个模型的能力元数据；与 host-api 的 `ModelsProviderModel` 对齐。 */
export type ModelProviderModel = {
  id: string
  label?: string
  contextWindow?: number
  maxOutputTokens?: number
  reasoningEfforts?: { id: string; label?: string }[]
  inputModalities?: ('text' | 'image')[]
  systemPromptUpdate?: 'in-history' | 'leading'
  /** 端点声明的输入价格（每百万 token）；0 表示端点声明这项免费。 */
  priceIn?: number
  /** 端点声明的输出价格（每百万 token）。 */
  priceOut?: number
}

/** `GET /api/models` 里的一个 provider 及其模型目录；与 host-api 的 `ModelsProviderInfo` 对齐。 */
export type ModelProvider = {
  id: string
  label?: string
  configured: boolean
  error?: string
  /** 最近一次目录发现失败的原因；成功过或没发现过时省略。 */
  catalogError?: string
  models: ModelProviderModel[]
}

/** `GET /api/models` 的模型目录。 */
export type ModelCatalog = {
  schemaVersion: number
  default: { model: string; provider: string }
  primaryRoutes: { name: string; model: string; provider: string }[]
  /** 已挂载的 provider 目录；宿主不提供时省略。 */
  providers?: ModelProvider[]
  /** 当前会话的模型选择；宿主不提供时省略。 */
  selection?: SessionModelSelection
}

/** 会话当前的模型选择；与 host-api 的 `ModelSelection` 对齐。 */
export type SessionModelSelection = {
  provider: string
  model: string
  /** 会话级推理力度；只在用户显式选择后出现。 */
  reasoningEffort?: string
}

export async function listHarnessModels(signal?: AbortSignal): Promise<ModelCatalog> {
  const catalog = await request<ModelCatalog>('/models', { signal })
  if (typeof catalog.default?.model === 'string' && catalog.default.model !== '') {
    defaultModel = catalog.default.model
  }
  return catalog
}

/**
 * `GET /api/llm` 里的一个 provider 配置：生效值 + 文件覆盖后的真实状态。
 *
 * key 只有掩码，没有明文字段；`apiKeyMasked` 缺省表示文件里没存 key（不是空串）。
 */
export type LlmProviderConfig = {
  id: string
  label?: string
  /** 生效的 baseURL（文件覆盖 ?? 环境变量 ?? provider 描述里的默认值）。 */
  baseURL?: string
  /** provider 描述里的默认 baseURL；表单占位用它。 */
  defaultBaseURL?: string
  /** 生效的环境变量名，不是 key。 */
  apiKeyEnv?: string
  /** 该环境变量在当前进程里是否有非空值。 */
  apiKeyEnvSet?: boolean
  /** 文件里存的 key 的掩码；缺省表示文件里没有 key。 */
  apiKeyMasked?: string
  configured: boolean
  /** 未配置的原因。 */
  error?: string
  /** 最近一次模型目录发现失败的原因。 */
  catalogError?: string
  /** 与 `/api/models` 同源的模型目录；发现失败时是上一次成功的列表。 */
  models: ModelProviderModel[]
}

/** `GET /api/llm` 的配置快照。 */
export type LlmConfigSnapshot = {
  schemaVersion: number
  home?: string
  /** `llm.json` 顶层的部署默认模型；文件没写或写坏时省略。 */
  default?: { model: string; provider: string }
  /** `llm.json` 顶层的判定者模型；省略表示判定跟着干活的路由走。 */
  judge?: { model: string; provider: string }
  selection?: SessionModelSelection
  providers: LlmProviderConfig[]
  warnings?: string[]
}

/**
 * `PUT /api/llm` 的增量更新：省略字段表示不改，`null` 表示清除（清除后回落到
 * 环境变量、默认值或内置缺省），空串由宿主拒绝。`default`、`judge` 与 provider
 * 配置字段可以同一次提交：只改路由时不带 `provider`。
 */
export type LlmProviderUpdate = {
  /** 要改的 provider id；只改路由时省略。 */
  provider?: string
  baseURL?: string | null
  apiKey?: string | null
  apiKeyEnv?: string | null
  /** 新的部署默认模型；`null` 清除，省略表示不改。 */
  default?: { provider: string; model: string } | null
  /** 新的判定者模型；`null` 清除（判定改跟部署路由走），省略表示不改。 */
  judge?: { provider: string; model: string } | null
}

/**
 * 读宿主模型配置：`GET /api/llm`。
 * @param signal - 取消信号。
 * @returns 配置快照（key 只有掩码）。
 */
export async function readLlmConfig(signal?: AbortSignal): Promise<LlmConfigSnapshot> {
  return await request<LlmConfigSnapshot>('/llm', { signal })
}

/**
 * 写一个 provider 的配置：`PUT /api/llm`。
 *
 * 成功时宿主返回与 GET 相同的快照，直接拿它替换页面状态；失败由宿主返回原文，
 * 这里不折算成成功。
 * @param update - 要改的字段；省略的字段保持不变。
 * @returns 写入后的配置快照。
 */
export async function writeLlmConfig(update: LlmProviderUpdate): Promise<LlmConfigSnapshot> {
  return await request<LlmConfigSnapshot>('/llm', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(update),
  })
}

/**
 * 切换既有会话的模型选择：`POST /api/session/model`。
 *
 * 后端先写会话头再改内存里的选择，所以成功返回表示切换已生效；从下一次模型
 * 请求开始使用新选择，正在流式执行的请求保持启动时的选择。会话还没打开时先
 * 用 `/api/session` 打开它。
 * @param sessionId - 目标会话 id。
 * @param selection - provider、模型与可选的推理力度。
 * @returns 生效后的选择。
 */
export async function selectHarnessModel(
  sessionId: string,
  selection: SessionModelSelection,
): Promise<SessionModelSelection> {
  await ensureSession(sessionId)
  const body = await request<{ selection?: SessionModelSelection }>('/session/model', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': sessionId },
    body: JSON.stringify(selection),
  })
  const applied = body.selection
  if (applied === undefined || typeof applied.provider !== 'string' || typeof applied.model !== 'string') {
    throw new Error('本地 Harness 服务没有返回模型选择。')
  }
  return applied
}

/**
 * 把一个未知值读成普通对象。
 * @param value - 待读值。
 * @returns 普通对象；不是对象时为 undefined。
 */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * 读服务端返回的能力表；只认识八种能力类型，坏形状直接跳过。
 *
 * 跳过而不是报错：能力表由服务端定义并校验，客户端只是展示；不认识的键不能
 * 被当成一种新模式能力，也不能让整条响应失败。
 * @param value - 原始能力表。
 * @returns 能力表。
 */
function capabilitiesOf(value: unknown): ModeCapabilities {
  const record = recordOf(value)
  if (record === undefined) return {}
  const capabilities: ModeCapabilities = {}
  for (const [key, raw] of Object.entries(record)) {
    const capability = MODE_CAPABILITY_IDS.find((id) => id === key)
    const requirement = recordOf(raw)
    if (capability === undefined || requirement === undefined || typeof requirement.required !== 'boolean') continue
    capabilities[capability] = { required: requirement.required }
  }
  return capabilities
}

/**
 * 读服务端返回的组织方式。
 * @param value - 原始组织方式。
 * @returns 组织方式；形状不认识时为 undefined。
 */
function organizationOf(value: unknown): ModeOrganization | undefined {
  if (typeof value === 'string') {
    if (value === 'single' || value === 'tool-loop') return { kind: value }
    return undefined
  }
  const record = recordOf(value)
  if (record === undefined) return undefined
  if (record.kind !== 'sequence') {
    return record.kind === 'single' || record.kind === 'tool-loop' ? { kind: record.kind } : undefined
  }
  if (!Array.isArray(record.phases) || record.phases.length === 0) return undefined
  const phases: ModeSequencePhase[] = []
  for (const raw of record.phases) {
    const phase = recordOf(raw)
    if (phase === undefined || typeof phase.id !== 'string' || phase.id === '') return undefined
    const organization = recordOf(phase.organization)
    const kind = typeof phase.organization === 'string' ? phase.organization : organization?.kind
    if (kind !== 'single' && kind !== 'tool-loop') return undefined
    phases.push({ id: phase.id, organization: { kind } })
  }
  return { kind: 'sequence', phases }
}

/**
 * 读一个模式本体（`GET /api/modes/:id` 的 `mode`、校验与保存的返回）。
 * @param value - 原始值。
 * @returns 模式本体；缺少必填字段时抛错。
 */
function modeContractOf(value: unknown): ModeContract {
  const record = recordOf(value)
  if (record === undefined || typeof record.id !== 'string' || record.id === '') {
    throw new Error('本地 Harness 服务返回的模式缺少 id。')
  }
  const organization = organizationOf(record.organization)
  if (organization === undefined) {
    throw new Error(`模式 ${record.id} 的 organization 形状无法识别。`)
  }
  return {
    id: record.id,
    ...(typeof record.description === 'string' ? { description: record.description } : {}),
    ...(typeof record.prompt === 'string' ? { prompt: record.prompt } : {}),
    capabilities: capabilitiesOf(record.capabilities),
    organization,
  }
}

/**
 * 列出模式：`GET /api/modes`。
 *
 * 列表行只有 id、说明与是否内置；要编辑的能力/组织/正文走 {@link readMode}。
 * 后端必须报告 `builtin`：客户端不再用硬编码的内置 id 猜，否则同名文件覆盖的
 * 内置模式会被错标成只读。
 * @param signal - 取消信号。
 * @returns 模式摘要，保持服务端顺序。
 */
export async function listModes(signal?: AbortSignal): Promise<ModeSummary[]> {
  const body = await request<{ modes?: unknown }>('/modes', { signal })
  if (!Array.isArray(body.modes)) throw new Error('本地 Harness 服务没有返回模式列表。')
  const modes: ModeSummary[] = []
  for (const item of body.modes) {
    const record = recordOf(item)
    if (record === undefined || typeof record.id !== 'string' || record.id === '') {
      throw new Error('本地 Harness 服务返回的模式行缺少 id。')
    }
    if (typeof record.builtin !== 'boolean') {
      throw new Error(`模式 ${record.id} 缺少 builtin 标记。`)
    }
    if (typeof record.routable !== 'boolean') {
      throw new Error(`模式 ${record.id} 缺少 routable 标记。`)
    }
    modes.push({
      id: record.id,
      ...(typeof record.description === 'string' && record.description !== ''
        ? { description: record.description }
        : {}),
      builtin: record.builtin,
      routable: record.routable,
    })
  }
  return modes
}

/**
 * 一条斜杠命令：`<home>/commands/<name>.md` 的名字与说明。
 *
 * 模板正文留在宿主：界面只需要名字做菜单，展开也由宿主在消息入口做一次。
 */
export type HarnessSlashCommand = {
  /** 命令名，即 `/` 后面要输入的那一段。 */
  name: string
  /** 一句话说明；命令文件没有写 front matter 时是正文首行。 */
  description?: string
}

/**
 * 列出命令：`GET /api/commands`。
 *
 * 命令目录不存在时宿主回空数组，不是错误；形状不对则是协议错误，抛出。
 * @param signal - 取消信号。
 * @returns 命令清单，保持服务端顺序。
 */
export async function listHarnessCommands(signal?: AbortSignal): Promise<readonly HarnessSlashCommand[]> {
  const body = await request<{ commands?: unknown }>('/commands', { signal })
  if (!Array.isArray(body.commands)) throw new Error('本地 Harness 服务没有返回命令清单。')
  const commands: HarnessSlashCommand[] = []
  for (const item of body.commands) {
    const record = recordOf(item)
    if (record === undefined || typeof record.name !== 'string' || record.name === '') {
      throw new Error('本地 Harness 服务返回的命令行缺少 name。')
    }
    commands.push({
      name: record.name,
      ...(typeof record.description === 'string' && record.description !== ''
        ? { description: record.description }
        : {}),
    })
  }
  return commands
}

/**
 * 读取一个模式的完整详情：`GET /api/modes/:id`。
 * 服务端返回 `{ mode, builtin, content }`。客户端不解析文件全文，也不在缺字段
 * 时自造：`mode` 是建草稿的唯一来源，`content` 只做“有没有未保存改动”的基线。
 * @param id - 模式 id。
 * @param signal - 取消信号。
 * @returns 模式详情。
 */
export async function readMode(id: string, signal?: AbortSignal): Promise<ModeDetail> {
  const body = await request<{ mode?: unknown; builtin?: unknown; content?: unknown }>(
    `/modes/${encodeURIComponent(id)}`,
    { signal },
  )
  const contract = modeContractOf(body.mode)
  if (typeof body.content !== 'string' || body.content.trim() === '') {
    throw new Error(`本地 Harness 服务没有返回模式 ${contract.id} 的文件正文。`)
  }
  if (typeof body.builtin !== 'boolean') {
    throw new Error(`本地 Harness 服务没有返回模式 ${contract.id} 的 builtin。`)
  }
  return { ...contract, builtin: body.builtin, content: body.content }
}

/**
 * 校验一份模式文件文本：`POST /api/modes/validate { id, content }`。
 *
 * 服务端是权威；HTTP 400 的 `{ ok: false, error }` 会转成一条没有字段路径的问题。
 * @param id - 模式 id。
 * @param content - 完整文件内容。
 * @returns 校验结论。
 */
export async function validateMode(id: string, content: string): Promise<ModeValidation> {
  try {
    const body = await request<{ ok?: unknown; mode?: unknown; error?: unknown }>('/modes/validate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, content }),
    })
    if (body.ok === false) {
      return {
        ok: false,
        issues: [{
          field: '',
          message: typeof body.error === 'string' && body.error !== '' ? body.error : '模式校验未通过。',
        }],
      }
    }
    return { ok: true, mode: modeContractOf(body.mode), issues: [] }
  } catch (error) {
    return {
      ok: false,
      unavailable: true,
      issues: [{ field: '', message: error instanceof Error ? error.message : String(error) }],
    }
  }
}

/**
 * 保存一份模式：`POST /api/modes { id, content }`。
 * @param id - 模式 id，必须与内容 front matter 的 id 一致。
 * @param content - 完整文件内容。
 */
export async function saveMode(id: string, content: string): Promise<void> {
  await request<unknown>('/modes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id, content }),
  })
}

/**
 * 删除一份模式的磁盘文件：`DELETE /api/modes/:id`。
 * @param id - 模式 id。
 * @returns 是否删除了文件；内置模式没有文件时是 false。
 */
export async function deleteMode(id: string): Promise<boolean> {
  const body = await request<{ deleted?: boolean }>(`/modes/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
  return body.deleted === true
}


/** `GET /api/jobs` 的一行任务；与宿主 `JobRow` 的形状一致。 */
export type HarnessJob = {
  /** 稳定任务 id。 */
  id: string
  /** 任务类型。 */
  kind: string
  /** 一行标签。 */
  label: string
  /** 状态；`unknown` 表示日志里只有 job/start。 */
  status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed' | 'unknown'
  /** 退出码。 */
  exitCode?: number | null
  /** 启动时间。 */
  startedAt: number
  /** 结算时间。 */
  endedAt?: number
  /** 结算说明。 */
  detail?: string
  /** 拥有会话；无主任务省略。 */
  owner?: string
  /** 是否有实时输出环。 */
  live: boolean
  /** 累计输出字节数。 */
  outputBytes?: number
  /** 环里保留的字节数。 */
  retainedBytes?: number
}

/** `GET /api/jobs/:id/output` 的响应；与宿主 `JobOutputPayload` 一致。 */
export type HarnessJobOutput = {
  /** 任务 id。 */
  id: string
  /** 任务状态。 */
  status: HarnessJob['status']
  /** 是否有实时输出环。 */
  live: boolean
  /** 读到的文本。 */
  output: string
  /** 起始绝对字节偏移。 */
  from: number
  /** 结束绝对字节偏移。 */
  nextOffset: number
  /** 因环淘汰读不到的字节数。 */
  lostBytes: number
  /** 累计输出字节数。 */
  outputBytes: number
  /** 历史任务没有输出环时为 true。 */
  unavailable?: boolean
  /** 不可用原因。 */
  reason?: string
}

/**
 * 校验宿主返回的一行任务；形状不对直接报错，不静默丢弃。
 * @param value - 原始值。
 * @returns 收窄后的任务行。
 */
function parseHarnessJob(value: unknown): HarnessJob {
  if (value === null || typeof value !== 'object') throw new Error('任务行必须是对象')
  const row = value as Record<string, unknown>
  if (typeof row.id !== 'string' || typeof row.kind !== 'string' || typeof row.label !== 'string') {
    throw new Error('任务行缺少 id/kind/label')
  }
  const statuses = new Set(['running', 'stopping', 'completed', 'killed', 'failed', 'unknown'])
  if (typeof row.status !== 'string' || !statuses.has(row.status)) {
    throw new Error(`任务 "${row.id}" 的状态无效：${String(row.status)}`)
  }
  if (typeof row.startedAt !== 'number' || typeof row.live !== 'boolean') {
    throw new Error(`任务 "${row.id}" 缺少 startedAt/live`)
  }
  return {
    id: row.id,
    kind: row.kind,
    label: row.label,
    status: row.status as HarnessJob['status'],
    ...(typeof row.exitCode === 'number' || row.exitCode === null ? { exitCode: row.exitCode } : {}),
    startedAt: row.startedAt,
    ...(typeof row.endedAt === 'number' ? { endedAt: row.endedAt } : {}),
    ...(typeof row.detail === 'string' ? { detail: row.detail } : {}),
    ...(typeof row.owner === 'string' ? { owner: row.owner } : {}),
    live: row.live,
    ...(typeof row.outputBytes === 'number' ? { outputBytes: row.outputBytes } : {}),
    ...(typeof row.retainedBytes === 'number' ? { retainedBytes: row.retainedBytes } : {}),
  }
}

/**
 * 列出会话可见的后台任务：`GET /api/jobs`。
 *
 * 宿主把所有会话自己的任务与无主任务合并返回；别人的任务不会出现。
 * @param sessionId - 目标会话；省略时用宿主当前会话。
 * @param signal - 可选取消信号。
 * @returns 按启动时间从新到旧的任务行。
 */
export async function listHarnessJobs(sessionId?: string, signal?: AbortSignal): Promise<HarnessJob[]> {
  if (sessionId !== undefined) await ensureSession(sessionId)
  const headers = sessionId === undefined ? undefined : { 'x-session-id': sessionId }
  const body = await request<{ jobs?: unknown }>('/jobs', { ...(headers === undefined ? {} : { headers }), signal })
  if (!Array.isArray(body.jobs)) throw new Error('本地 Harness 服务没有返回任务列表。')
  return body.jobs.map((entry) => parseHarnessJob(entry))
}

/**
 * 读一个任务的保留输出：`GET /api/jobs/:id/output?offset=`。
 *
 * 这是人类观察路径，不消耗模型游标；历史任务会返回 `unavailable`。
 * @param sessionId - 目标会话。
 * @param id - 任务 id。
 * @param offset - 起始绝对字节偏移。
 * @returns 输出投影。
 */
export async function readHarnessJobOutput(
  sessionId: string | undefined,
  id: string,
  offset = 0,
): Promise<HarnessJobOutput> {
  if (sessionId !== undefined) await ensureSession(sessionId)
  const query = new URLSearchParams({ offset: String(offset) })
  const body = await request<Record<string, unknown>>(
    `/jobs/${encodeURIComponent(id)}/output?${query.toString()}`,
    sessionId === undefined ? {} : { headers: { 'x-session-id': sessionId } },
  )
  if (typeof body.output !== 'string' || typeof body.from !== 'number' || typeof body.nextOffset !== 'number') {
    throw new Error('本地 Harness 服务没有返回任务输出。')
  }
  return {
    id: typeof body.id === 'string' ? body.id : id,
    status: typeof body.status === 'string' ? body.status as HarnessJob['status'] : 'unknown',
    live: body.live === true,
    output: body.output,
    from: body.from,
    nextOffset: body.nextOffset,
    lostBytes: typeof body.lostBytes === 'number' ? body.lostBytes : 0,
    outputBytes: typeof body.outputBytes === 'number' ? body.outputBytes : 0,
    ...(body.unavailable === true ? { unavailable: true } : {}),
    ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
  }
}

/**
 * 停止一个任务：`POST /api/jobs/:id/kill`。
 *
 * 宿主按 owner 校验可见性；别人的或历史任务会被拒绝。
 * @param sessionId - 目标会话。
 * @param id - 任务 id。
 * @returns 宿主返回的结局与任务行。
 */
export async function killHarnessJob(sessionId: string | undefined, id: string): Promise<{ outcome: 'requested' | 'already-finished'; job: HarnessJob }> {
  if (sessionId !== undefined) await ensureSession(sessionId)
  const body = await request<{ outcome?: unknown; job?: unknown }>(
    `/jobs/${encodeURIComponent(id)}/kill`,
    { method: 'POST', ...(sessionId === undefined ? {} : { headers: { 'x-session-id': sessionId } }) },
  )
  if (body.outcome !== 'requested' && body.outcome !== 'already-finished') {
    throw new Error('本地 Harness 服务没有返回停止结果。')
  }
  return { outcome: body.outcome, job: parseHarnessJob(body.job) }
}

/** 一条排队消息；只在宿主进程内有效。 */
export type HarnessQueuedMessage = {
  /** 队列 id。 */
  id: string
  /** 原样文本。 */
  content: string
  /** 入队时间。 */
  at: number
}

/**
 * 校验宿主返回的一条排队消息。
 * @param value - 原始值。
 * @returns 收窄后的条目。
 */
function parseQueuedMessage(value: unknown): HarnessQueuedMessage {
  if (value === null || typeof value !== 'object') throw new Error('排队条目必须是对象')
  const row = value as Record<string, unknown>
  if (typeof row.id !== 'string' || typeof row.content !== 'string' || typeof row.at !== 'number') {
    throw new Error('排队条目缺少 id/content/at')
  }
  return { id: row.id, content: row.content, at: row.at }
}

/**
 * 把一条消息排到当前轮之后：`POST /api/session/queue`。
 *
 * 队列只在宿主进程内，进程重启或会话关闭后消失；消息执行时才写进会话记录
 * （source 为 `queue`）。
 * @param sessionId - 目标会话；省略时用宿主当前会话。
 * @param message - 非空文本。
 * @returns 入队后的条目。
 */
export async function queueHarnessMessage(
  sessionId: string | undefined,
  message: string,
): Promise<HarnessQueuedMessage> {
  if (sessionId !== undefined) await ensureSession(sessionId)
  const body = await request<{ queued?: unknown }>('/session/queue', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(sessionId === undefined ? {} : { 'x-session-id': sessionId }),
    },
    body: JSON.stringify({ message }),
  })
  return parseQueuedMessage(body.queued)
}

/**
 * 列出宿主进程内尚未执行的排队消息：`GET /api/session/queue`。
 * @param sessionId - 目标会话；省略时用宿主当前会话。
 * @returns 按入队顺序的条目。
 */
export async function listHarnessQueue(sessionId?: string): Promise<HarnessQueuedMessage[]> {
  if (sessionId !== undefined) await ensureSession(sessionId)
  const body = await request<{ queue?: unknown }>('/session/queue', {
    ...(sessionId === undefined ? {} : { headers: { 'x-session-id': sessionId } }),
  })
  if (!Array.isArray(body.queue)) throw new Error('本地 Harness 服务没有返回排队列表。')
  return body.queue.map((entry) => parseQueuedMessage(entry))
}

/**
 * 删除一条尚未执行的排队消息：`DELETE /api/session/queue/:id`。
 * @param sessionId - 目标会话。
 * @param id - 队列 id。
 * @returns 是否删除成功。
 */
export async function removeHarnessQueued(sessionId: string, id: string): Promise<boolean> {
  await ensureSession(sessionId)
  const body = await request<{ removed?: unknown }>(
    `/session/queue/${encodeURIComponent(id)}`,
    { method: 'DELETE', headers: { 'x-session-id': sessionId } },
  )
  return body.removed === true
}

/**
 * 把一条用户消息注入正在运行的当前轮：`POST /api/session/steer`。
 *
 * 不新开轮；没有运行中的轮时宿主返回 409，这里抛错由调用方提示改用 queue。
 * @param sessionId - 目标会话；省略时用宿主当前会话。
 * @param message - 非空文本。
 */
export async function steerHarnessMessage(sessionId: string | undefined, message: string): Promise<void> {
  if (sessionId !== undefined) await ensureSession(sessionId)
  await request('/session/steer', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(sessionId === undefined ? {} : { 'x-session-id': sessionId }),
    },
    body: JSON.stringify({ message }),
  })
}

/**
 * 分叉一个会话：`POST /api/session/fork`。
 *
 * `atSeq` 含切点，允许落在开放轮次中间；省略时由宿主选择最近的轮次边界。
 * @param sessionId - 源会话 id。
 * @param atSeq - 可选的切点事件 seq。
 * @returns 新会话 id 与来源。
 */
export async function forkHarnessSession(
  sessionId: string,
  atSeq?: number,
): Promise<{ sessionId: string; forkedFrom: string }> {
  await ensureSession(sessionId)
  const body = await request<{ sessionId?: unknown; forkedFrom?: unknown }>('/session/fork', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': sessionId },
    body: JSON.stringify({ sessionId, ...(atSeq === undefined ? {} : { atSeq }) }),
  })
  if (typeof body.sessionId !== 'string') throw new Error('本地 Harness 服务没有返回分叉会话 id。')
  return { sessionId: body.sessionId, forkedFrom: typeof body.forkedFrom === 'string' ? body.forkedFrom : sessionId }
}

/**
 * 上传一张图片到 `POST /api/attachments`。
 *
 * 请求体是 `{ mediaType, data, name? }`，`data` 为标准 base64（不带 `data:`
 * 前缀）；响应里的引用只含内容地址，发送消息与缩略图都靠它。
 * @param input - MIME、base64 与可选展示名。
 * @returns 已持久化的图片引用。
 */
export async function uploadImageAttachment(input: {
  readonly mediaType: string
  readonly data: string
  readonly name?: string
}): Promise<ImageAttachmentRef> {
  const body = await request<{ ref?: ImageAttachmentRef }>('/attachments', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  })
  const ref = body.ref
  if (ref === undefined || typeof ref.sha256 !== 'string' || typeof ref.mediaType !== 'string') {
    throw new Error('本地 Harness 服务没有返回有效的图片引用。')
  }
  return ref
}

/**
 * 上传一份非图片文件到 `POST /api/attachments`。
 *
 * 显式带 `kind: 'file'`，因此 mediaType 即使看起来像图片也按文件存；响应里的
 * 引用带展示名，文件 chip 与下载都用它。
 * @param input - MIME、base64 与展示名。
 * @returns 已持久化的文件引用。
 */
export async function uploadFileAttachment(input: {
  readonly mediaType: string
  readonly data: string
  readonly name: string
}): Promise<FileAttachmentRef> {
  const body = await request<{ ref?: FileAttachmentRef }>('/attachments', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...input, kind: 'file' }),
  })
  const ref = body.ref
  if (
    ref === undefined
    || typeof ref.sha256 !== 'string'
    || typeof ref.mediaType !== 'string'
    || typeof ref.name !== 'string'
  ) {
    throw new Error('本地 Harness 服务没有返回有效的文件引用。')
  }
  return ref
}

/** 已取回的缩略图 blob URL；按 sha256 缓存，同一图片只下载一次。 */
const previewUrls = new Map<string, Promise<string>>()

/**
 * 取一张已上传图片的缩略图 URL。
 *
 * 浏览器 `<img>` 不能带 Bearer 头，所以先用现有 fetch 头方式取回字节，再转成
 * blob URL；token 与 `x-session-id` 都沿用同一套请求头。
 * @param ref - 图片引用。
 * @returns blob URL；失败时 reject。
 */
export function attachmentPreviewUrl(ref: ImageAttachmentRef): Promise<string> {
  const cached = previewUrls.get(ref.sha256)
  if (cached !== undefined) return cached
  const task = (async (): Promise<string> => {
    const response = await fetch(`${basePath}/attachments/${encodeURIComponent(ref.sha256)}`, {
      headers: headersOf(),
      cache: 'no-store',
    })
    if (!response.ok) throw new Error(`无法读取图片附件（HTTP ${response.status}）。`)
    return URL.createObjectURL(await response.blob())
  })()
  previewUrls.set(ref.sha256, task)
  task.catch(() => previewUrls.delete(ref.sha256))
  return task
}

/**
 * 下载一份已上传文件。
 *
 * `<a download>` 不能带 Bearer 头，所以沿用缩略图那套：先用请求头取回字节，
 * 转成 blob URL 后用临时 anchor 触发下载；`mediaType` 与 `name` 放在查询串里，
 * 让后端按文件引用读回字节。blob URL 延后释放，避免浏览器还没开始读就被回收。
 * @param ref - 文件引用。
 */
export async function downloadAttachmentFile(ref: FileAttachmentRef): Promise<void> {
  const params = new URLSearchParams({ mediaType: ref.mediaType, name: ref.name })
  const response = await fetch(
    `${basePath}/attachments/${encodeURIComponent(ref.sha256)}?${params.toString()}`,
    { headers: headersOf(), cache: 'no-store' },
  )
  if (!response.ok) throw new Error(`无法下载附件（HTTP ${response.status}）。`)
  const blobUrl = URL.createObjectURL(await response.blob())
  const anchor = document.createElement('a')
  anchor.href = blobUrl
  anchor.download = ref.name
  anchor.rel = 'noopener'
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(blobUrl), 10_000)
}

export type RunOptions = {
  approvalPolicy?: 'ask' | 'workspace' | 'full'
  reasoningEffort?: string
  sessionId?: string
  /** 仅记入本地运行记录；当前后端按会话选择模型。 */
  model?: string
  /** 随消息发送的图片附件；有已上传图片时组装成 blocks。 */
  attachments?: readonly Attachment[]
}

export type SessionSummary = {
  id: string
  workspaceId: string
  title: string
  /** 创建时间；`/api/sessions` 不报告时省略，不能拿 `updatedAt` 顶替。 */
  createdAt?: number
  updatedAt: number
  pinned: boolean
  /** 已保存但无法读取的行带宿主报告的原始错误。 */
  error?: string
  /** 会话当前的模型选择；`/api/sessions` 不报告时省略。 */
  selection?: SessionModelSelection
  /** 会话创建/恢复时选择的模式 id；`/api/sessions` 不报告时省略。 */
  mode?: string
}

export type SessionDetail = SessionSummary & { runIds: string[] }

type RawSession = {
  id?: unknown
  title?: unknown
  preview?: unknown
  error?: unknown
  updatedAt?: unknown
  provider?: unknown
  model?: unknown
  reasoningEffort?: unknown
  mode?: unknown
}

/**
 * 从 `/api/sessions` 的原始条目里取出会话头记录的模型选择。
 * @param raw - 原始条目。
 * @returns 三字段齐全（provider/model）时的选择；不合法时省略。
 */
function selectionFieldsOf(raw: RawSession): { selection?: SessionModelSelection } {
  if (typeof raw.provider !== 'string' || raw.provider === '') return {}
  if (typeof raw.model !== 'string' || raw.model === '') return {}
  return {
    selection: {
      provider: raw.provider,
      model: raw.model,
      ...(typeof raw.reasoningEffort === 'string' && raw.reasoningEffort !== ''
        ? { reasoningEffort: raw.reasoningEffort }
        : {}),
    },
  }
}

/** 读取完整会话目录。被更新的请求取代后，迟到的响应不能清除新会话的运行记录。 */
export async function listHarnessSessions(
  workspaceId: string,
  options: { signal?: AbortSignal } = {},
): Promise<SessionSummary[]> {
  const body = await request<{ sessions?: RawSession[] }>('/sessions', { signal: options.signal })
  if (!Array.isArray(body.sessions)) throw new Error('本地 Harness 服务没有返回会话列表。')
  const summaries: SessionSummary[] = []
  for (const session of body.sessions) {
    if (typeof session.id !== 'string' || session.id === '') {
      throw new Error('本地 Harness 服务返回的会话行缺少 id。')
    }
    if (typeof session.updatedAt !== 'number' || !Number.isFinite(session.updatedAt)) {
      throw new Error(`会话 ${session.id} 缺少 updatedAt。`)
    }
    const title = typeof session.title === 'string' && session.title !== ''
      ? session.title
      : typeof session.preview === 'string' && session.preview !== '' ? session.preview
        : typeof session.error === 'string' ? session.id : '新会话'
    summaries.push({
      id: session.id,
      workspaceId,
      title,
      updatedAt: session.updatedAt,
      pinned: false,
      ...(typeof session.error === 'string' ? { error: session.error } : {}),
      ...selectionFieldsOf(session),
      ...(typeof session.mode === 'string' && session.mode !== '' ? { mode: session.mode } : {}),
    })
  }
  options.signal?.throwIfAborted()
  const ids = new Set(summaries.map((summary) => summary.id))
  discardSessions((id) => !ids.has(id))
  return summaries
}

/**
 * 释放已删除会话的请求路由与运行正文。宿主也可能在其他标签页删除会话。
 * @param removed - 该会话是否已被删除。
 */
function discardSessions(removed: (id: string) => boolean): void {
  if (currentSessionId !== null && removed(currentSessionId)) currentSessionId = null
  for (const [runId, run] of runs) {
    if (run.sessionId !== undefined && removed(run.sessionId)) runs.delete(runId)
  }
}

/** 删除指定会话，不切换到目标，也不触发历史恢复。 */
export async function deleteHarnessSession(sessionId: string): Promise<void> {
  const receipt = await request<{ sessionId?: unknown; deleted?: unknown }>('/session/delete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId }),
  })
  if (receipt.sessionId !== sessionId || receipt.deleted !== true) {
    throw new Error(`宿主未确认删除会话 ${sessionId}。`)
  }
  discardSessions((id) => id === sessionId)
}

/** 清空宿主会话后，默认请求指向回执里的新会话。 */
export async function clearHarnessSessions(): Promise<{ removed: number; sessionId: string }> {
  const receipt = await request<{ removed?: unknown; sessionId?: unknown }>('/sessions', { method: 'DELETE' })
  const { removed, sessionId } = receipt
  if (typeof removed !== 'number' || !Number.isInteger(removed) || removed < 0 ||
      typeof sessionId !== 'string' || sessionId === '') {
    throw new Error('宿主未确认清空会话。')
  }
  runs.clear()
  currentSessionId = sessionId
  return { removed, sessionId }
}

/**
 * 读当前打开会话的头：`GET /api/session`。
 *
 * 会话创建时如果没显式给 mode，服务端用的是自己的默认模式；客户端不猜这个
 * 默认值，建会话后用它把真实 mode 补回本地会话。缺字段就是缺字段，
 * 调用方按需回落。
 * @returns 会话头里客户端关心的字段。
 */
export interface HarnessSessionHeader {
  /** 服务端报告的当前会话 id。 */
  readonly sessionId?: string
  /** 会话头里的模式 id。 */
  readonly mode?: string
  /** 用户固定的方式；省略表示按策略路由。 */
  readonly pinnedMode?: string
}

/**
 * 读一个会话的头：`GET /api/session`。
 *
 * 带上 `sessionId` 时按 `x-session-id` 读指定会话（宿主只认它真开着的会话）；
 * 省略时读运行时当前会话。策略、固定方式与当前方式都只来自这里，客户端不维护
 * 第二份。
 * @param sessionId - 指定会话；省略时读运行时当前会话。
 * @returns 会话头里的 sessionId / mode / 策略与固定方式；缺失的字段省略。
 */
export async function readHarnessSessionHeader(sessionId?: string): Promise<HarnessSessionHeader> {
  const body = await request<{
    sessionId?: unknown
    mode?: unknown
    pinnedMode?: unknown
  }>('/session', sessionId === undefined ? {} : { headers: { 'x-session-id': sessionId } })
  return {
    ...(typeof body.sessionId === 'string' && body.sessionId !== '' ? { sessionId: body.sessionId } : {}),
    ...(typeof body.mode === 'string' && body.mode !== '' ? { mode: body.mode } : {}),
    ...(typeof body.pinnedMode === 'string' && body.pinnedMode !== '' ? { pinnedMode: body.pinnedMode } : {}),
  }
}

/**
 * 确认宿主已经打开某个会话：`GET /api/session`（带 `x-session-id`）失败时
 * 用 `POST /api/session` 打开。发消息前的宿主事实读取要先经过它，否则会读到
 * 另一个会话。
 * @param sessionId - 目标会话；undefined 时什么都不做。
 */
export async function ensureHarnessSession(sessionId: string | undefined): Promise<void> {
  await ensureSession(sessionId)
}

/**
 * 固定或清除会话的固定方式：`POST /api/session/pin`。
 *
 * `null` 表示“跟随系统选择”；固定一个非当前方式会被宿主拒绝（那是切换方式）。
 * @param mode - 要固定的方式 id，或 null 清除。
 * @param sessionId - 指定会话；省略时用运行时当前会话。
 * @returns 写回后的固定方式；清除时为 undefined。
 */
export async function setSessionPin(mode: string | null, sessionId?: string): Promise<string | undefined> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (sessionId !== undefined) headers['x-session-id'] = sessionId
  const body = await request<{ pinnedMode?: unknown }>('/session/pin', {
    method: 'POST',
    headers,
    body: JSON.stringify({ mode }),
  })
  if (body.pinnedMode === undefined) return undefined
  if (typeof body.pinnedMode !== 'string' || body.pinnedMode === '') {
    throw new Error('宿主返回了无法解析的固定方式。')
  }
  return body.pinnedMode
}

/** 新建会话；给了模式时按该模式创建。 */
export async function createHarnessSession(
  workspaceId: string,
  title?: string,
  mode?: string,
): Promise<SessionDetail> {
  const created = await request<{ sessionId?: string }>('/session', {
    method: 'POST',
    ...(mode === undefined || mode === ''
      ? {}
      : {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode }),
      }),
  })
  let id = typeof created.sessionId === 'string' && created.sessionId !== '' ? created.sessionId : undefined
  if (id === undefined) {
    const status = await request<StatusPayload>('/status')
    if (typeof status.cwd === 'string' && status.cwd !== '') cachedCwd = status.cwd
    id = typeof status.sessionId === 'string' && status.sessionId !== '' ? status.sessionId : undefined
  }
  if (id === undefined) throw new Error('本地 Harness 服务没有报告新会话 id。')
  currentSessionId = id
  const now = Date.now()
  return {
    id,
    workspaceId,
    title: title?.trim() ? title.trim() : '新会话',
    // 会话刚在这里创建，`now` 是客户端观察到的创建时刻，不是从服务端字段猜的。
    createdAt: now,
    updatedAt: now,
    pinned: false,
    runIds: [],
    ...(mode === undefined || mode === '' ? {} : { mode }),
  }
}

/** 一个活跃的 subagent。 */
export interface SubagentSummary {
  /** 子 agent 的会话/agent id。 */
  readonly childId: string
  /** 父 agent id。 */
  readonly parentId: string
  /** 显示名。 */
  readonly name: string
  /** 嵌套深度。 */
  readonly depth: number
}

/** 读取活跃 subagent 列表。 */
export async function listSubagents(signal?: AbortSignal): Promise<SubagentSummary[]> {
  const body = await request<{ subagents?: unknown }>('/subagents', { signal })
  if (!Array.isArray(body.subagents)) throw new Error('本地 Harness 服务没有返回 subagent 列表。')
  const subagents: SubagentSummary[] = []
  for (const item of body.subagents) {
    const record = recordOf(item)
    if (record === undefined || typeof record.childId !== 'string' || record.childId === '') {
      throw new Error('本地 Harness 服务返回的 subagent 行缺少 childId。')
    }
    subagents.push({
      childId: record.childId,
      parentId: typeof record.parentId === 'string' ? record.parentId : '',
      name: typeof record.name === 'string' && record.name !== '' ? record.name : record.childId,
      depth: typeof record.depth === 'number' && Number.isFinite(record.depth) ? record.depth : 0,
    })
  }
  return subagents
}

/**
 * 停止一个活跃 subagent。
 * @param childId - 子 agent id。
 * @returns 服务端是否报告已停止。
 */
export async function stopSubagent(childId: string): Promise<boolean> {
  const body = await request<{ stopped?: boolean }>('/subagents/stop', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ childId }),
  })
  return body.stopped === true
}

/** 插件运行时状态；`blocked` 表示依赖不满足而没有执行。 */
export type PluginStatus = 'loaded' | 'failed' | 'disabled' | 'blocked'

/** 清单声明的工具/服务权限；只是安装期比对用的声明，不是安全边界。 */
export interface PluginPermissionDeclaration {
  /** 清单 `permissions.tools` 声明的工具名。 */
  readonly tools: readonly string[]
  /** 清单 `permissions.services` 声明的服务名；旧行没有时省略。 */
  readonly services?: readonly string[]
}

/** 一个已加载的插件（`GET /api/plugins` 的行）。可选字段表示后端没有报告，不补默认值。 */
export interface PluginRow {
  /** 插件名。 */
  readonly name: string
  /** 版本。 */
  readonly version?: string
  /** 运行时状态。 */
  readonly status?: PluginStatus
  /** 加载/依赖/权限失败的原因。 */
  readonly error?: string
  /** 清单描述。 */
  readonly description?: string
  /** 依赖声明（name → 版本范围）。 */
  readonly dependencies?: Readonly<Record<string, string>>
  /** 清单的工具/服务权限声明；后端未上报时省略。 */
  readonly permissions?: PluginPermissionDeclaration
  /** 已安装工件的内容哈希；dev 省略。 */
  readonly contentHash?: string
  /** 来源：经事务安装进锁文件，或手工放置的 dev 副本。 */
  readonly source?: 'installed' | 'dev'
}

/**
 * 读一行插件；`name` 非空才算有效行，其余字段类型不符就省略该字段。
 *
 * 省略而不是编默认值：状态未知时插件页自己显示“状态未知”，不能顺手写成已加载。
 * @param value - 原始行。
 * @returns 插件行；不是对象或缺 name 时抛错。
 */
function parsePluginRow(value: unknown): PluginRow {
  const record = recordOf(value)
  if (record === undefined || typeof record.name !== 'string' || record.name === '') {
    throw new Error('本地 Harness 服务返回的插件行缺少 name。')
  }
  const dependencies = record.dependencies
  const permissions = recordOf(record.permissions)
  const tools = Array.isArray(permissions?.tools)
    ? permissions.tools.filter((tool): tool is string => typeof tool === 'string' && tool !== '')
    : undefined
  const services = Array.isArray(permissions?.services)
    ? permissions.services.filter((service): service is string => typeof service === 'string' && service !== '')
    : undefined
  return {
    name: record.name,
    ...(typeof record.version === 'string' && record.version !== '' ? { version: record.version } : {}),
    ...(record.status === 'loaded' || record.status === 'failed' || record.status === 'disabled' || record.status === 'blocked'
      ? { status: record.status }
      : {}),
    ...(typeof record.error === 'string' && record.error !== '' ? { error: record.error } : {}),
    ...(typeof record.description === 'string' && record.description !== '' ? { description: record.description } : {}),
    ...(dependencies !== null && typeof dependencies === 'object' && !Array.isArray(dependencies)
      ? { dependencies: dependencies as Record<string, string> }
      : {}),
    ...(tools === undefined
      ? {}
      : { permissions: { tools, ...(services === undefined ? {} : { services }) } }),
    ...(typeof record.contentHash === 'string' && record.contentHash !== '' ? { contentHash: record.contentHash } : {}),
    ...(record.source === 'installed' || record.source === 'dev' ? { source: record.source } : {}),
  }
}

/**
 * 读取已加载插件列表：`GET /api/plugins`。
 * @param signal - 取消信号。
 * @returns 插件行，保持服务端顺序。
 */
export async function listPlugins(signal?: AbortSignal): Promise<readonly PluginRow[]> {
  const body = await request<{ plugins?: unknown }>('/plugins', { signal })
  if (!Array.isArray(body.plugins)) throw new Error('本地 Harness 服务没有返回插件列表。')
  return body.plugins.map(parsePluginRow)
}

/**
 * 发一个插件动作；非 2xx 由 {@link request} 抛出，并保留服务端错误文本。
 * @param action - 动作名。
 * @param body - 请求体。
 */
async function pluginAction(action: 'reload' | 'disable' | 'enable' | 'install' | 'remove', body: Record<string, string>): Promise<void> {
  await request<unknown>(`/plugins/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/**
 * 从本地目录安装插件包：`POST /api/plugins/install`。
 * @param path - 本地插件目录。
 */
export async function installPlugin(path: string): Promise<void> {
  const trimmed = path.trim()
  if (trimmed === '') throw new Error('安装插件需要本地目录路径。')
  await pluginAction('install', { path: trimmed })
}

/**
 * 从 npm registry 安装插件：`POST /api/plugins/install`（body `{ spec }`）。
 * @param spec - npm 包名/版本范围，例如 `@scope/plugin@1.2.0`。
 */
export async function installPluginSpec(spec: string): Promise<void> {
  const trimmed = spec.trim()
  if (trimmed === '') throw new Error('从 registry 安装插件需要 package spec。')
  await pluginAction('install', { spec: trimmed })
}

/**
 * 删除一个已安装的插件包：`POST /api/plugins/remove`。
 * @param name - 插件名。
 */
export async function removePlugin(name: string): Promise<void> {
  await pluginAction('remove', { name })
}

/**
 * 重载一个插件：`POST /api/plugins/reload`。
 * @param name - 插件名。
 */
export async function reloadPlugin(name: string): Promise<void> {
  await pluginAction('reload', { name })
}

/**
 * 启用或禁用一个插件：`POST /api/plugins/enable|disable`。
 * @param name - 插件名。
 * @param enabled - true 启用，false 禁用。
 */
export async function setPluginEnabled(name: string, enabled: boolean): Promise<void> {
  await pluginAction(enabled ? 'enable' : 'disable', { name })
}

/** `GET /api/tasks` 里的一次 attempt。 */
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
  readonly status: 'pending' | 'running' | 'completed' | 'failed' | 'interrupted' | 'cancelled'
  /** 已开始的 attempt 数。 */
  readonly attempts: number
  /** 每次 attempt 的记录。 */
  readonly history: readonly TaskAttemptRow[]
  /** 创建它的会话；无主时省略。 */
  readonly owner?: string
  /** 创建时间（epoch 毫秒）。 */
  readonly createdAt: number
  /** 最近状态变化时间（epoch 毫秒）。 */
  readonly updatedAt: number
  /** 当前或最近 job id。 */
  readonly jobId?: string
  /** 失败/中断原因。 */
  readonly error?: string
  /** 结果摘要。 */
  readonly result?: string
}

/** `GET /api/tasks` 的载荷；`available=false` 表示 harness 没挂任务库。 */
export interface TasksPayload {
  /** 载荷版本；当前为 1。 */
  readonly schemaVersion: 1
  /** 本 harness 是否挂载了持久任务库。 */
  readonly available: boolean
  /** 当前会话可见的任务，按更新时间从新到旧。 */
  readonly tasks: readonly TaskRow[]
}

/** 任务状态；后端报告未知值时按行报错，不猜成某个状态。 */
const TASK_STATUSES: readonly TaskRow['status'][] = [
  'pending',
  'running',
  'completed',
  'failed',
  'interrupted',
  'cancelled',
]

/**
 * 读一次 attempt；缺必填字段时抛错。
 * @param value - 原始值。
 * @returns attempt 行。
 */
function parseTaskAttempt(value: unknown): TaskAttemptRow {
  const record = recordOf(value)
  if (record === undefined || typeof record.attempt !== 'number' || typeof record.status !== 'string') {
    throw new Error('本地 Harness 服务返回的任务 attempt 缺少 attempt/status。')
  }
  return {
    attempt: record.attempt,
    status: record.status,
    ...(typeof record.jobId === 'string' ? { jobId: record.jobId } : {}),
    ...(typeof record.startedAt === 'number' ? { startedAt: record.startedAt } : {}),
    ...(typeof record.endedAt === 'number' ? { endedAt: record.endedAt } : {}),
    ...(typeof record.error === 'string' ? { error: record.error } : {}),
    ...(typeof record.result === 'string' ? { result: record.result } : {}),
  }
}

/**
 * 读一行任务；形状不对直接抛错，不静默丢弃。
 * @param value - 原始值。
 * @returns 任务行。
 */
function parseTaskRow(value: unknown): TaskRow {
  const record = recordOf(value)
  if (record === undefined || typeof record.id !== 'string' || record.id === '') {
    throw new Error('本地 Harness 服务返回的任务行缺少 id。')
  }
  if (
    typeof record.kind !== 'string'
    || typeof record.title !== 'string'
    || typeof record.instruction !== 'string'
    || typeof record.status !== 'string'
    || !TASK_STATUSES.includes(record.status as TaskRow['status'])
    || typeof record.attempts !== 'number'
    || !Array.isArray(record.history)
    || typeof record.createdAt !== 'number'
    || typeof record.updatedAt !== 'number'
  ) {
    throw new Error(`任务 ${record.id} 的形状不完整。`)
  }
  return {
    id: record.id,
    kind: record.kind,
    title: record.title,
    instruction: record.instruction,
    status: record.status as TaskRow['status'],
    attempts: record.attempts,
    history: record.history.map(parseTaskAttempt),
    ...(typeof record.owner === 'string' ? { owner: record.owner } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(typeof record.jobId === 'string' ? { jobId: record.jobId } : {}),
    ...(typeof record.error === 'string' ? { error: record.error } : {}),
    ...(typeof record.result === 'string' ? { result: record.result } : {}),
  }
}

/**
 * 列出当前会话可见的持久任务：`GET /api/tasks`。
 * @param signal - 取消信号。
 * @returns 任务载荷；`available=false` 由 UI 显示“本 harness 没挂任务库”。
 */
export async function listTasks(signal?: AbortSignal): Promise<TasksPayload> {
  const body = await request<{ schemaVersion?: unknown; available?: unknown; tasks?: unknown }>(
    '/tasks',
    { signal },
  )
  if (body.schemaVersion !== 1 || typeof body.available !== 'boolean' || !Array.isArray(body.tasks)) {
    throw new Error('本地 Harness 服务没有返回任务列表。')
  }
  return {
    schemaVersion: 1,
    available: body.available,
    tasks: body.tasks.map(parseTaskRow),
  }
}

/**
 * 对一行任务发动作：`POST /api/tasks/<id>/<start|retry|cancel>`。
 * 404/409 由 {@link request} 原样抛出，调用方展示服务端消息。
 * @param action - 动作。
 * @param id - 任务 id。
 * @returns 动作后的任务行。
 */
async function taskAction(action: 'start' | 'retry' | 'cancel', id: string): Promise<TaskRow> {
  const body = await request<{ task?: unknown }>(`/tasks/${encodeURIComponent(id)}/${action}`, {
    method: 'POST',
  })
  return parseTaskRow(body.task)
}

/** 启动一个 pending/failed 任务：`POST /api/tasks/<id>/start`。 */
export async function startTask(id: string): Promise<TaskRow> {
  return await taskAction('start', id)
}

/** 重试一个已结束的任务：`POST /api/tasks/<id>/retry`。 */
export async function retryTask(id: string): Promise<TaskRow> {
  return await taskAction('retry', id)
}

/** 取消一个 pending/running 任务：`POST /api/tasks/<id>/cancel`。 */
export async function cancelTask(id: string): Promise<TaskRow> {
  return await taskAction('cancel', id)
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
  /** 金额单位。 */
  readonly currency?: string
  /** 有价格的模型成本之和。 */
  readonly total?: number
  /** 按模型的用量。 */
  readonly models: readonly UsageModelRow[]
  /** 查不到价格的调用数。 */
  readonly unknownCalls: number
}

/**
 * 读取指定会话的用量汇总。
 * @param sessionId - 已打开的会话 id。
 * @param signal - 取消信号。
 * @returns 用量载荷。
 */
export async function readUsage(sessionId: string, signal?: AbortSignal): Promise<UsagePayload> {
  const body = await sessionRequest<UsagePayload>(sessionId, '/usage', { signal })
  if (
    body.schemaVersion !== 1
    || typeof body.calls !== 'number'
    || typeof body.inputTokens !== 'number'
    || typeof body.outputTokens !== 'number'
    || typeof body.unknownCalls !== 'number'
    || !Array.isArray(body.models)
  ) {
    throw new Error('本地 Harness 服务没有返回用量数据。')
  }
  return body
}

/**
 * 打开一个已保存会话并读取它的轮次历史。
 *
 * 会话先进宿主内存（`POST /api/session`），历史再按 id 读（`x-session-id`）：
 * 两步都钉在同一个会话上，不会因为别处切了当前会话而读到别人的轮次。轮次 →
 * RunView 的映射只在 harness-session 里做。
 *
 * 宿主只有一个“当前会话”，所以「打开 + 读 history」必须成对串行：同时点开
 * 两个会话时，后来的那次会等在队列上，而不是被宿主的 opening 折叠成同一个。
 */
export function readHarnessSession(id: string, signal?: AbortSignal): Promise<SessionDetail> {
  const next = sessionOpenQueue.then(() => openHarnessSession(id, signal))
  // 队列自身不因一次失败断掉；失败照常抛给调用方。
  sessionOpenQueue = next.then(() => undefined, () => undefined)
  return next
}

/** 「打开会话 + 读历史」的串行队列；见 {@link readHarnessSession}。 */
let sessionOpenQueue: Promise<unknown> = Promise.resolve()

async function openHarnessSession(id: string, signal?: AbortSignal): Promise<SessionDetail> {
  if (id !== currentSessionId) {
    const switched = await request<{ sessionId?: string }>('/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: id }),
      signal,
    })
    if (typeof switched.sessionId === 'string' && switched.sessionId !== '' && switched.sessionId !== id) {
      throw new Error(`本地 Harness 服务打开的是会话 ${switched.sessionId}，不是请求的 ${id}。`)
    }
    currentSessionId = id
  }
  const body = await request<{ turns?: unknown }>('/history', {
    headers: { 'x-session-id': id },
    ...(signal === undefined ? {} : { signal }),
  })
  if (!Array.isArray(body.turns)) throw new Error('本地 Harness 服务没有返回轮次历史。')
  const turns = body.turns.map((turn) => {
    if (!isHistoryTurn(turn)) throw new Error('本地 Harness 服务返回的轮次形状不完整。')
    return turn
  })
  const views = runsFromTurns(id, turns)

  for (const view of views) {
    runs.set(view.id, {
      sessionId: id,
      view,
      reducer: null,
      events: [],
      finished: true,
      controller: new AbortController(),
      waiters: new Set(),
    })
  }

  const last = views[views.length - 1]
  const first = views[0]
  return {
    id,
    workspaceId: 'local',
    title: titleFromTurns(turns),
    // 创建时间取第一轮历史事件的时间；没有历史时省略，不拿当前时间伪装。
    ...(first === undefined ? {} : { createdAt: first.createdAt }),
    // 没有任何轮次时没有可报告的更新时间，0 表示未知。
    updatedAt: last?.updatedAt ?? 0,
    pinned: false,
    runIds: views.map((view) => view.id),
  }
}

/**
 * 服务端轨迹 span 的公共字段（`/api/trace` 的 `trace` 树）。
 *
 * 与 `@new-harness/session-trace` 的公开形状对齐；浏览器包不 import 服务端
 * 实现，只复制类型，避免把 Node 依赖带进前端 bundle。
 */
export interface HarnessTraceSpan {
  /** 树内稳定 id。 */
  readonly id: string
  /** 显示名。 */
  readonly name: string
  /** 类别。 */
  readonly kind: 'turn' | 'step' | 'model' | 'tool'
  /** 打开 span 的事件 seq。 */
  readonly startSeq: number
  /** 关闭 span 的事件 seq；未闭合时省略。 */
  readonly endSeq?: number
  /** 起点时间（epoch ms）。 */
  readonly startAt: number
  /** 结束时间；未闭合 span 取日志末尾。 */
  readonly endAt: number
  /** 已记录耗时；持续中的 span 仅有参考值，UI 不应据此伪造实时耗时。 */
  readonly durationMs: number
  /** 状态。 */
  readonly status: 'running' | 'ok' | 'error' | 'cancelled'
  /** 附加事实；键随类别不同。 */
  readonly attributes: Readonly<Record<string, string | number | boolean>>
}

/** 模型调用 span。 */
export interface HarnessTraceModel extends HarnessTraceSpan {
  /** 类别。 */
  readonly kind: 'model'
}

/** 工具调用 span。 */
export interface HarnessTraceTool extends HarnessTraceSpan {
  /** 类别。 */
  readonly kind: 'tool'
  /** 请求它的工具调用 id；日志缺 id 时省略。 */
  readonly callId?: string
}

/** 一个 step。 */
export interface HarnessTraceStep extends HarnessTraceSpan {
  /** 类别。 */
  readonly kind: 'step'
  /** 1-based 步号。 */
  readonly step: number
  /** 这一步的模型调用。 */
  readonly models: readonly HarnessTraceModel[]
  /** 这一步请求的工具。 */
  readonly tools: readonly HarnessTraceTool[]
}

/** 一轮。 */
export interface HarnessTraceTurn extends HarnessTraceSpan {
  /** 类别。 */
  readonly kind: 'turn'
  /** 1-based 轮次。 */
  readonly turn: number
  /** 轮次结局；未闭合时省略。 */
  readonly outcome?: 'completed' | 'failed' | 'cancelled'
  /** 这一轮的 step 树。 */
  readonly steps: readonly HarnessTraceStep[]
  /** 工具调用总数。 */
  readonly toolCount: number
  /** 模型调用总数。 */
  readonly modelCalls: number
}

/** `GET /api/trace` 的响应。 */
export interface HarnessTracePayload {
  /** 载荷版本。 */
  readonly schemaVersion: 1
  /** 会话 id。 */
  readonly sessionId: string
  /** 轮次树；旧日志没有 step/start 时不伪造。 */
  readonly trace: readonly HarnessTraceTurn[]
}

/**
 * 读取一个已保存会话的执行轨迹。
 * @param sessionId - 会话 id；省略时读服务端当前会话。
 * @param signal - 取消信号。
 * @returns 轨迹载荷。
 */
export async function readHarnessTrace(sessionId?: string, signal?: AbortSignal): Promise<HarnessTracePayload> {
  const query = sessionId === undefined ? '' : `?sessionId=${encodeURIComponent(sessionId)}`
  return await request<HarnessTracePayload>(`/trace${query}`, { signal })
}

/** 一次运行：页面事件流 + 归约后的 RunView。 */
type RunRecord = {
  /** 运行所属的会话，历史与实时运行都按它释放。 */
  sessionId?: string
  view: RunView
  reducer: LiveRunReducer | null
  events: PageEvent[]
  finished: boolean
  controller: AbortController
  waiters: Set<() => void>
}

const runs = new Map<string, RunRecord>()

function wake(record: RunRecord): void {
  for (const waiter of [...record.waiters]) waiter()
}

function appendEvent(record: RunRecord, event: PageEvent): void {
  record.events.push(event)
  record.reducer?.apply([event])
  record.view.updatedAt = Date.now()
  wake(record)
}

function finishRun(record: RunRecord, phase: RunView['status']): void {
  if (record.finished) return
  record.view.status = phase
  record.view.updatedAt = Date.now()
  record.finished = true
  wake(record)
}

async function sessionIsOpen(sessionId: string): Promise<boolean> {
  try {
    // GET /api/session 只是读当前 harness：带 x-session-id 时探测目标会话是否已打开，不切换。
    await request<{ sessionId?: string }>('/session', { headers: { 'x-session-id': sessionId } })
    return true
  } catch (error) {
    if (error instanceof RequestError && error.status === 404) return false
    throw error
  }
}

async function ensureSession(sessionId: string | undefined): Promise<void> {
  if (sessionId === undefined || sessionId === currentSessionId) return
  // 已打开的会话可以直接用 x-session-id 发消息，不必把服务端当前会话切走。
  if (await sessionIsOpen(sessionId)) return
  const switched = await request<{ sessionId?: string }>('/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId }),
  })
  currentSessionId = typeof switched.sessionId === 'string' && switched.sessionId !== ''
    ? switched.sessionId
    : sessionId
}

function approvalPolicyOf(value: RunOptions['approvalPolicy']): RunView['approvalPolicy'] {
  return value === 'workspace' ? 'auto' : value === 'full' ? 'full' : 'ask'
}

/** 一次 chat 流里的配对状态：工具调用按发起顺序收尾，审批 id 缺省时自增。 */
type StreamState = {
  tools: number
  approvals: number
  openTools: string[]
}

function pageEventOf(name: string, payload: Record<string, unknown>, state: StreamState): PageEvent | null {
  if (name === 'input') {
    // 这一轮的用户正文由宿主给：命令展开只发生在宿主，客户端不复制那套规则。
    if (typeof payload.text !== 'string') {
      throw new Error('input event is missing text')
    }
    return { type: 'input', text: payload.text }
  }
  if (name === 'delta') {
    const text = typeof payload.text === 'string' ? payload.text : ''
    return text === '' ? null : { type: 'text-delta', text }
  }
  if (name === 'tool') {
    state.tools += 1
    // 当前服务端必须带 record 的 callId；缺失是协议错误，不按顺序猜。
    if (typeof payload.callId !== 'string' || payload.callId === '') {
      throw new Error('tool event is missing callId')
    }
    const callId = payload.callId
    state.openTools.push(callId)
    const toolName = typeof payload.name === 'string' && payload.name !== '' ? payload.name : '工具调用'
    return {
      type: 'tool-start',
      callId,
      name: toolName,
      ...(typeof payload.arguments === 'string' ? { arguments: payload.arguments } : {}),
    }
  }
  if (name === 'tool-result') {
    // 当前服务端必须带 callId；缺失是协议错误，不按 FIFO 猜。
    if (typeof payload.callId !== 'string' || payload.callId === '') {
      throw new Error('tool-result event is missing callId')
    }
    const callId = payload.callId
    const pending = state.openTools.indexOf(callId)
    if (pending >= 0) state.openTools.splice(pending, 1)
    // 工具返回的图片引用：与历史回放用同一个还原函数，卡片据此渲染缩略图。
    const attachments = attachmentsFromBlocks(payload.blocks)
    return {
      type: 'tool-result',
      callId,
      content: typeof payload.content === 'string' ? payload.content : '',
      isError: payload.isError === true,
      ...(attachments.length === 0 ? {} : { attachments }),
    }
  }
  if (name === 'assistant-blocks') {
    // 模型回复里的图片引用：与历史回放用同一个还原函数，挂在当前 assistant
    // 气泡上；没有可渲染附件时返回 null。
    const attachments = attachmentsFromBlocks(payload.blocks)
    return attachments.length === 0 ? null : { type: 'assistant-attachments', attachments }
  }
  if (name === 'approval') {
    const id = typeof payload.id === 'string' && payload.id !== ''
      ? payload.id
      : `approval-${++state.approvals}`
    return {
      type: 'approval',
      id,
      command: typeof payload.command === 'string' ? payload.command : '',
    }
  }
  if (name === 'present') return presentEventOf(payload)
  if (name === 'present-failed') {
    return {
      type: 'error',
      message: `present 失败：${typeof payload.error === 'string' && payload.error !== '' ? payload.error : '宿主没有给出原因'}`,
    }
  }
  if (name === 'action') return actionEventOf(payload)
  if (name === 'action-failed') return actionFailedEventOf(payload)
  if (name === 'judge') return judgeEventOf(payload)
  if (name === 'error') {
    return {
      type: 'error',
      message: typeof payload.message === 'string' && payload.message !== ''
        ? payload.message
        : '运行出错。',
    }
  }
  if (name === 'done') return { type: 'done' }
  return null
}

const decoder = new TextDecoder()

/**
 * `POST /api/chat` 的 SSE：逐块解析成页面事件，写进运行记录供流式消费者读。
 * 后端可能在监听器和 whenIdle 上对同一次失败各报一次 error；连续重复的
 * 错误只保留一条。
 */
async function pump(
  record: RunRecord,
  prompt: string,
  sessionId: string | undefined,
  attachments: readonly Attachment[] = [],
): Promise<void> {
  try {
    const headers = headersOf({ headers: { 'content-type': 'application/json' } })
    if (sessionId !== undefined) headers.set('x-session-id', sessionId)
    const blocks = chatBlocksFromComposer(prompt, attachments)
    const response = await fetch(basePath + '/chat', {
      method: 'POST',
      headers,
      cache: 'no-store',
      signal: record.controller.signal,
      body: JSON.stringify({
        message: prompt,
        ...(blocks.length === 0 ? {} : { blocks }),
      }),
    })
    if (!response.ok) {
      const body = response.headers.get('content-type')?.includes('application/json')
        ? await response.json().catch(() => null)
        : null
      throw new Error(response.status === 401
        ? '鉴权失败：请通过带 token 的地址打开工作台。'
        : errorText(body, `本地 Harness 服务返回 HTTP ${response.status}。`))
    }
    if (response.body === null) throw new Error('本地 Harness 服务没有返回事件流。')

    const state: StreamState = { tools: 0, approvals: 0, openTools: [] }
    let sawDone = false

    const consume = (block: string): void => {
      let name = 'message'
      let data = ''
      for (const line of block.split('\n')) {
        if (line.startsWith('event: ')) name = line.slice(7)
        else if (line.startsWith('data: ')) data += line.slice(6)
      }
      if (data === '') return
      let payload: Record<string, unknown>
      try {
        const parsed: unknown = JSON.parse(data)
        if (parsed === null || typeof parsed !== 'object') return
        payload = parsed as Record<string, unknown>
      } catch {
        return
      }
      const event = pageEventOf(name, payload, state)
      if (event === null) return
      if (event.type === 'error') {
        const last = record.events[record.events.length - 1]
        if (last !== undefined && last.type === 'error' && last.message === event.message) return
      }
      appendEvent(record, event)
      if (event.type === 'done') sawDone = true
    }

    const reader = response.body.getReader()
    let buffer = ''
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let index = buffer.indexOf('\n\n')
        while (index >= 0) {
          const block = buffer.slice(0, index)
          buffer = buffer.slice(index + 2)
          consume(block)
          index = buffer.indexOf('\n\n')
        }
      }
    } finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }

    if (record.finished) return
    if (sawDone) {
      finishRun(record, record.view.status === 'failed' ? 'failed' : 'done')
      return
    }
    appendEvent(record, { type: 'error', message: '事件流在没有 done 事件的情况下结束。' })
    finishRun(record, 'failed')
  } catch (error) {
    // 停止已经把记录收尾了；迟到的中止/网络错误不再追加第二个终态。
    if (record.finished) return
    if (record.controller.signal.aborted) {
      finishRun(record, 'stopped')
      return
    }
    appendEvent(record, {
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
    })
    finishRun(record, 'failed')
  }
}

/**
 * 启动一次运行：立即返回本地运行 id，SSE 在后台写入内存 RunView。
 * 当前后端按会话推进多轮，所以 `sessionId` 决定消息发到哪个会话。
 */
export async function startRun(
  _workspace: Workspace,
  prompt: string,
  options?: RunOptions,
): Promise<{ id: string }> {
  const settings: RunOptions = options ?? {}
  const attachments = settings.attachments ?? []
  await ensureSession(settings.sessionId)
  const id = crypto.randomUUID()
  const reducer = new LiveRunReducer({
    scope: id,
    prompt,
    model: settings.model ?? defaultModel,
    time: Date.now(),
    ...(attachments.length === 0 ? {} : { attachments }),
  })
  reducer.run.approvalPolicy = approvalPolicyOf(settings.approvalPolicy)
  reducer.run.effort = settings.reasoningEffort
  const record: RunRecord = {
    sessionId: settings.sessionId ?? currentSessionId ?? undefined,
    view: reducer.run,
    reducer,
    events: [],
    finished: false,
    controller: new AbortController(),
    waiters: new Set(),
  }
  runs.set(id, record)
  void pump(record, prompt, settings.sessionId, attachments)
  return { id }
}

export function readRun(id: string): Promise<RunView> {
  const record = runs.get(id)
  if (record === undefined) return Promise.reject(new Error(`找不到运行记录：${id}。`))
  return Promise.resolve(record.view)
}

export type RunUsage = { inputTokens: number; outputTokens: number; totalTokens: number }

export async function readRunUsage(id: string): Promise<RunUsage> {
  const record = runs.get(id)
  if (record === undefined) throw new Error(`找不到运行记录：${id}。`)
  const usage = record.view.usage
  const inputTokens = usage?.input ?? 0
  const outputTokens = usage?.output ?? 0
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens }
}

function waitForChange(record: RunRecord, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = (): void => {
      record.waiters.delete(done)
      signal.removeEventListener('abort', done)
      resolve()
    }
    record.waiters.add(done)
    signal.addEventListener('abort', done, { once: true })
  })
}

/**
 * 从运行记录读增量视图。`after` 是已读事件条数（store 首次传 0）；有新的
 * 页面事件到达就把整份 RunView 快照回调给消费者。
 */
export async function streamRunUpdates(
  id: string,
  after: number,
  signal: AbortSignal,
  receive: (view: RunView) => void,
): Promise<void> {
  const record = runs.get(id)
  if (record === undefined) throw new Error(`找不到运行记录：${id}。`)
  let cursor = after
  const flush = (): void => {
    if (record.events.length <= cursor) return
    cursor = record.events.length
    receive(record.view)
  }
  for (;;) {
    flush()
    if (record.finished) return
    if (signal.aborted) throw new DOMException('事件流已取消。', 'AbortError')
    await waitForChange(record, signal)
  }
}

/** 审批点击后同步运行记录里的审批卡，避免下一个快照把状态改回等待。 */
export function resolveRunApproval(
  runId: string,
  requestId: string,
  status: 'approved' | 'denied' | 'always',
): void {
  const record = runs.get(runId)
  record?.reducer?.resolveApproval(requestId, status)
  if (record !== undefined) wake(record)
}

export async function cancelRun(id: string): Promise<Record<string, never>> {
  const record = runs.get(id)
  // 已经结束的运行没有可中止的动作；重复停止是幂等的。
  if (record !== undefined && !record.finished) {
    record.controller.abort()
    record.reducer?.markStopped()
    // 中止连接后立刻收尾本地记录，不让界面等网络栈回调才从运行中退出。
    finishRun(record, 'stopped')
  }
  return {}
}

export type ApprovalResponse = { decision: 'allow-once' | 'deny' } | { answers: Record<string, string> }

/**
 * 回应审批。当前后端只有 `POST /api/approval { id, allow }`：一次性命令审批。
 * 输入类请求（answers）没有对应路由，明确报错。
 */
export async function respondToHarnessRequest(
  _id: string,
  requestId: string,
  response: ApprovalResponse,
): Promise<{ resolved?: boolean }> {
  if ('answers' in response) throw new Error('当前后端未接入：回答问题。')
  return request<{ resolved?: boolean }>('/approval', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: requestId, allow: response.decision !== 'deny' }),
  })
}

// —— 当前后端没有的能力。明确抛错，不静默假成功。——

/** 重试运行当前后端未接入。 */
export async function retryRun(_id: string): Promise<{ id: string }> {
  throw new Error('当前后端未接入：重试运行。')
}

/** 运行分叉当前后端未接入。 */
export async function forkRun(
  _id: string,
  _messageIndex: number,
  _prompt: string,
  _title?: string,
): Promise<{ id: string }> {
  throw new Error('当前后端未接入：分叉运行。')
}

/** 续跑运行当前后端未接入；继续对话直接发 `/api/chat`。 */
export async function resumeRun(
  _id: string,
  _prompt: string,
  _mode?: 'plan' | 'execute',
): Promise<{ id: string }> {
  throw new Error('当前后端未接入：续跑运行。')
}

/** 重命名/固定会话当前后端未接入。 */
export async function updateHarnessSession(
  _id: string,
  _patch: { title?: string; pinned?: boolean },
): Promise<SessionDetail> {
  throw new Error('当前后端未接入：修改会话。')
}
