import {
  LiveRunReducer,
  isHistoryTurn,
  runsFromTurns,
  titleFromTurns,
} from './harness-session'
import type { HistoryTurn, PageEvent, RunView } from './harness-session'
import { attachmentsFromBlocks, chatBlocksFromComposer } from './attachments'
import type { Attachment, FileAttachmentRef, ImageAttachmentRef } from './types'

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

/** `apps/client` 组件沿用的旧名字；`Workspace` 是同一个页面模型。 */
export type HarnessWorkspace = Workspace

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
  capabilities?: { permissionUpdates?: boolean }
}

export type ServiceStatus =
  | {
      kind: 'connected'
      model: string
      provider: string
      accepting: boolean
      closing: boolean
      storageHealthy: boolean
      /** 当前后端不能在一次运行中改权限；恒为 false。 */
      permissionUpdates: boolean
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
      typeof body.accepting !== 'boolean' || typeof body.closing !== 'boolean' ||
      typeof body.storageHealthy !== 'boolean') {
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
    storageHealthy: body.storageHealthy,
    // 旧协议用它决定是否 PATCH 运行权限；当前后端没有这条路由。
    permissionUpdates: body.capabilities?.permissionUpdates === true,
  }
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
}

/** `GET /api/models` 里的一个 provider 及其模型目录；与 host-api 的 `ModelsProviderInfo` 对齐。 */
export type ModelProvider = {
  id: string
  label?: string
  configured: boolean
  error?: string
  models: ModelProviderModel[]
}

/** `GET /api/models` 的模型目录。 */
export type ModelCatalog = {
  schemaVersion: number
  default: { model: string; provider: string }
  primaryRoutes: { name: string; model: string; provider: string }[]
  /** 已挂载的 provider 目录；宿主不提供时省略。 */
  providers?: ModelProvider[]
}

export async function listHarnessModels(signal?: AbortSignal): Promise<ModelCatalog> {
  const catalog = await request<ModelCatalog>('/models', { signal })
  if (typeof catalog.default?.model === 'string' && catalog.default.model !== '') {
    defaultModel = catalog.default.model
  }
  return catalog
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
  mode?: 'plan'
  permission?: 'ask' | 'workspace' | 'full'
  reasoningEffort?: 'low' | 'medium' | 'high'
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
  createdAt: number
  updatedAt: number
  archived: boolean
  archivedAt?: number
  pinned: boolean
  runCount: number
  latestRunId?: string
  active: boolean
}

export type SessionDetail = SessionSummary & { runIds: string[] }

type RawSession = {
  id?: unknown
  title?: unknown
  preview?: unknown
  updatedAt?: unknown
}

export async function listHarnessSessions(
  workspaceId: string,
  options: { includeArchived?: boolean; signal?: AbortSignal } = {},
): Promise<SessionSummary[]> {
  const body = await request<{ sessions?: RawSession[] }>('/sessions', { signal: options.signal })
  const sessions = Array.isArray(body.sessions) ? body.sessions : []
  const summaries: SessionSummary[] = []
  for (const session of sessions) {
    if (typeof session.id !== 'string' || session.id === '') continue
    const updatedAt = typeof session.updatedAt === 'number' && Number.isFinite(session.updatedAt)
      ? session.updatedAt
      : Date.now()
    const title = typeof session.title === 'string' && session.title !== ''
      ? session.title
      : typeof session.preview === 'string' && session.preview !== '' ? session.preview : '新会话'
    summaries.push({
      id: session.id,
      workspaceId,
      title,
      createdAt: updatedAt,
      updatedAt,
      archived: false,
      pinned: false,
      runCount: 0,
      // `/api/sessions` 不报告运行状态。这里的 active 不能拿“当前会话”顶替：
      // store 把它当作“正在运行”，标错会禁掉该会话的发送。
      active: false,
    })
  }
  return summaries
}

/**
 * 新建会话：`POST /api/session` 不带目标即创建。返回的 id 优先取自响应体，
 * 缺省时读 `/api/status` 报告的当前会话。
 */
export async function createHarnessSession(workspaceId: string, title?: string): Promise<SessionDetail> {
  const created = await request<{ sessionId?: string }>('/session', { method: 'POST' })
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
    createdAt: now,
    updatedAt: now,
    archived: false,
    pinned: false,
    runCount: 0,
    active: false,
    runIds: [],
  }
}

/**
 * 打开一个已保存会话并读取它的轮次历史。历史路由读服务端当前会话，所以先
 * `/api/session` 切换；轮次 → RunView 的映射只在 harness-session 里做。
 */
export async function readHarnessSession(id: string, signal?: AbortSignal): Promise<SessionDetail> {
  if (id !== currentSessionId) {
    const switched = await request<{ sessionId?: string }>('/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: id }),
      signal,
    })
    currentSessionId = typeof switched.sessionId === 'string' && switched.sessionId !== ''
      ? switched.sessionId
      : id
  }
  const body = await request<{ turns?: unknown }>('/history', { signal })
  const turns = Array.isArray(body.turns) ? body.turns.filter(isHistoryTurn) : []
  const views = runsFromTurns(id, turns, { model: defaultModel })

  for (const view of views) {
    runs.set(view.id, {
      view,
      reducer: null,
      events: [],
      finished: true,
      controller: new AbortController(),
      waiters: new Set(),
    })
  }

  return {
    id,
    workspaceId: 'local',
    title: titleFromTurns(turns),
    createdAt: views[0]?.createdAt ?? Date.now(),
    updatedAt: views[views.length - 1]?.updatedAt ?? Date.now(),
    archived: false,
    pinned: false,
    runCount: views.length,
    ...(views.length > 0 ? { latestRunId: views[views.length - 1].id } : {}),
    // 历史会话在读的时候没有在跑的运行；store 只把 active 当作“运行中”。
    active: false,
    runIds: views.map((view) => view.id),
  }
}

/** 一次运行：页面事件流 + 归约后的 RunView。 */
type RunRecord = {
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

function permissionMode(value: RunOptions['permission']): RunView['permission'] {
  return value === 'workspace' ? 'auto' : value === 'full' ? 'full' : 'ask'
}

/** 一次 chat 流里的配对状态：工具调用按发起顺序收尾，审批 id 缺省时自增。 */
type StreamState = {
  tools: number
  approvals: number
  openTools: string[]
}

function pageEventOf(name: string, payload: Record<string, unknown>, state: StreamState): PageEvent | null {
  if (name === 'delta') {
    const text = typeof payload.text === 'string' ? payload.text : ''
    return text === '' ? null : { type: 'text-delta', text }
  }
  if (name === 'tool') {
    state.tools += 1
    // 后端带上 record 的 callId/参数；老服务端没有时按顺序兜底。
    const callId = typeof payload.callId === 'string' && payload.callId !== ''
      ? payload.callId
      : `call-${state.tools}`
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
    // 有 callId 时直接配对；老服务端没带 id，按发起顺序（FIFO）兜底。
    const known = typeof payload.callId === 'string' && payload.callId !== ''
    const callId = known ? payload.callId as string : state.openTools.shift() ?? `call-${++state.tools}`
    if (known) {
      const pending = state.openTools.indexOf(callId)
      if (pending >= 0) state.openTools.splice(pending, 1)
    }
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
    // 气泡上；没有可渲染附件时返回 null（老服务端不会发这个事件）。
    const attachments = attachmentsFromBlocks(payload.blocks)
    return attachments.length === 0 ? null : { type: 'assistant-attachments', attachments }
  }
  if (name === 'approval') {
    const id = typeof payload.id === 'string' && payload.id !== ''
      ? payload.id
      : `approval-${++state.approvals}`
    return { type: 'approval', id, command: typeof payload.command === 'string' ? payload.command : '' }
  }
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
  options?: 'plan' | RunOptions,
): Promise<{ id: string }> {
  const settings: RunOptions = typeof options === 'string' ? { mode: options } : (options ?? {})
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
  reducer.run.permission = permissionMode(settings.permission)
  reducer.run.effort = settings.reasoningEffort ?? 'high'
  const record: RunRecord = {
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

/** 运行中途改权限当前后端未接入。 */
export async function updateRunPermission(
  _id: string,
  _permission: 'ask' | 'workspace' | 'full',
): Promise<{ id: string; permission: 'ask' | 'workspace' | 'full' }> {
  throw new Error('当前后端未接入：运行中更新权限。')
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

/** 删除会话当前后端未接入。 */
export async function deleteHarnessSession(_id: string): Promise<SessionDetail> {
  throw new Error('当前后端未接入：删除会话。')
}
