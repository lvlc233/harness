import type { HarnessRun, RunEvent, RunStatus } from '../contract/harness'
import type { HostEvent } from '../contract/protocol'
import type { summarizeCost } from '../run/cost'
import { summarizeUsage } from '../run/usage'

// 当前后端只提供一套 `/api`：会话承载多轮对话，运行（run）由客户端在内存里
// 记录。这里把 SSE 事件翻译成旧的 HostEvent / RunEvent 形状，让 store 与组件
// 继续用原来的运行记录模型，不需要改写 UI。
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
class HarnessRequestError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'HarnessRequestError'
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
    if (response.status === 401) throw new HarnessRequestError('鉴权失败：请通过带 token 的地址打开工作台。', 401)
    throw new HarnessRequestError(
      errorText(body, `本地 Harness 服务返回 HTTP ${response.status}。`),
      response.status,
    )
  }
  if (body === null) throw new Error('本地 Harness 服务返回了无法解析的响应。')
  return body as T
}

export type HarnessWorkspace = { id: string; path: string }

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

export type HarnessServiceStatus =
  | {
      kind: 'connected'
      model: string
      accepting: boolean
      closing: boolean
      storageHealthy: boolean
      /** 当前后端不能在一次运行中改权限；恒为 false。 */
      permissionUpdates: boolean
    }
  | { kind: 'unauthorized' | 'disconnected' | 'invalid' }

export async function readHarnessServiceStatus(signal: AbortSignal): Promise<HarnessServiceStatus> {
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
    accepting: body.accepting,
    closing: body.closing,
    storageHealthy: body.storageHealthy,
    // 旧协议用它决定是否 PATCH 运行权限；当前后端没有这条路由。
    permissionUpdates: body.capabilities?.permissionUpdates === true,
  }
}

export async function bindHarnessWorkspace(id: string, path: string): Promise<HarnessWorkspace> {
  // 当前后端没有 projects 概念：工作区就是服务进程的 cwd，绑定只保留调用方给的名字。
  return { id, path }
}

let workspaceCache: HarnessWorkspace[] | null = null

export async function listHarnessWorkspaces(signal: AbortSignal): Promise<HarnessWorkspace[]> {
  if (workspaceCache !== null) return workspaceCache
  const status = await request<StatusPayload>('/status', { signal })
  const path = typeof status.cwd === 'string' ? status.cwd
    : typeof status.home === 'string' ? status.home
      : cachedCwd ?? ''
  const workspaces = [{ id: 'local', path }]
  if (path !== '') workspaceCache = workspaces
  return workspaces
}

type ProjectDirectory = {
  entries: { name: string; path: string; directory: boolean; link: boolean }[]
  truncated: boolean
}

export function readHarnessDirectory(_workspaceId: string, path: string, signal: AbortSignal) {
  const params = new URLSearchParams({ path })
  return request<ProjectDirectory>(`/tree?${params}`, { signal })
}

export function readHarnessFile(_workspaceId: string, path: string, signal: AbortSignal) {
  const params = new URLSearchParams({ path })
  return request<{ text: string }>(`/file?${params}`, { signal })
}

export type HarnessModelCatalog = {
  schemaVersion: number
  default: { model: string; provider: string }
  primaryRoutes: { name: string; model: string; provider: string }[]
}

export async function listHarnessModels(signal?: AbortSignal): Promise<HarnessModelCatalog> {
  const catalog = await request<HarnessModelCatalog>('/models', { signal })
  if (typeof catalog.default?.model === 'string' && catalog.default.model !== '') {
    defaultModel = catalog.default.model
  }
  return catalog
}

export type HarnessRunOptions = {
  mode?: 'plan'
  permission?: 'ask' | 'workspace' | 'full'
  reasoningEffort?: 'low' | 'medium' | 'high'
  sessionId?: string
  /** 仅记入本地运行记录；当前后端按会话选择模型。 */
  model?: string
}

export type HarnessSessionSummary = {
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

export type HarnessSessionDetail = HarnessSessionSummary & { runIds: string[] }

type RawSession = {
  id?: unknown
  title?: unknown
  preview?: unknown
  updatedAt?: unknown
}

export async function listHarnessSessions(
  workspaceId: string,
  options: { includeArchived?: boolean; signal?: AbortSignal } = {},
): Promise<HarnessSessionSummary[]> {
  const body = await request<{ sessions?: RawSession[] }>('/sessions', { signal: options.signal })
  const sessions = Array.isArray(body.sessions) ? body.sessions : []
  const summaries: HarnessSessionSummary[] = []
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
export async function createHarnessSession(workspaceId: string, title?: string): Promise<HarnessSessionDetail> {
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

type HistoryTurn = {
  turn: number
  startSeq?: number
  input: string
  reply?: string
  outcome?: 'completed' | 'failed' | 'cancelled'
}

function isHistoryTurn(value: unknown): value is HistoryTurn {
  return value !== null && typeof value === 'object' &&
    typeof (value as { turn?: unknown }).turn === 'number' &&
    typeof (value as { input?: unknown }).input === 'string'
}

function titleFromTurns(turns: HistoryTurn[]): string {
  const first = turns.find((turn) => turn.input.trim() !== '')
  if (first === undefined) return '新会话'
  const text = first.input.replace(/\s+/g, ' ').trim()
  return text.length > 24 ? `${text.slice(0, 23).trimEnd()}…` : text
}

/**
 * 打开一个已保存会话并读取它的轮次历史。切换会话是 GET `/api/history` 的
 * 前提：历史路由读的是服务端当前（或 `x-session-id` 指定的）会话。
 */
export async function readHarnessSession(id: string, signal?: AbortSignal): Promise<HarnessSessionDetail> {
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

  const now = Date.now()
  const total = turns.length
  const runIds: string[] = []
  let createdAt = now
  let updatedAt = now

  turns.forEach((turn, index) => {
    // 历史轮次没有时间戳：按轮次顺序往过去递推，保证链内 createdAt 递增。
    const time = now - (total - index) * 1000
    if (index === 0) createdAt = time
    updatedAt = time + 500
    // 会话前缀避免不同会话的 turn-1 在缓存里互相覆盖。
    const runId = `turn-${id}-${turn.turn}`
    const status: RunStatus = turn.outcome === 'failed' ? 'failed' : 'done'
    const events: RunEvent[] = [
      { seq: 1, time, event: { type: 'text', text: typeof turn.reply === 'string' ? turn.reply : '' } },
      { seq: 2, time: time + 500, event: { type: 'done' } },
    ]
    const record: HarnessRun = {
      id: runId,
      workspaceId: 'local',
      boxId: runId,
      cwd: cachedCwd ?? '',
      model: defaultModel,
      permission: 'ask',
      prompt: turn.input,
      status,
      createdAt: time,
      updatedAt: time + 500,
      sessionId: id,
      events,
      transcript: [],
    }
    runs.set(runId, {
      record,
      events,
      status,
      finished: true,
      controller: new AbortController(),
      waiters: new Set(),
    })
    runIds.push(runId)
  })

  return {
    id,
    workspaceId: 'local',
    title: titleFromTurns(turns),
    createdAt,
    updatedAt,
    archived: false,
    pinned: false,
    runCount: turns.length,
    ...(runIds.length > 0 ? { latestRunId: runIds[runIds.length - 1] } : {}),
    // 历史会话在读的时候没有在跑的运行；store 只把 active 当作“运行中”。
    active: false,
    runIds,
  }
}

/** 一次本地运行：事件按 seq 追加，流式消费者从游标处读增量。 */
type CachedRun = {
  record: HarnessRun
  events: RunEvent[]
  status: RunStatus
  finished: boolean
  controller: AbortController
  waiters: Set<() => void>
}

const runs = new Map<string, CachedRun>()

function wake(run: CachedRun): void {
  for (const waiter of [...run.waiters]) waiter()
}

function append(run: CachedRun, event: HostEvent, time = Date.now()): void {
  run.events.push({ seq: run.events.length + 1, time, event })
  run.record.updatedAt = time
  wake(run)
}

function finish(run: CachedRun, status: RunStatus): void {
  run.status = status
  run.record.status = status
  run.record.updatedAt = Date.now()
  run.finished = true
  wake(run)
}

async function sessionIsOpen(sessionId: string): Promise<boolean> {
  try {
    // GET /api/session 只是读当前 harness：带 x-session-id 时探测目标会话是否已打开，不切换。
    await request<{ sessionId?: string }>('/session', { headers: { 'x-session-id': sessionId } })
    return true
  } catch (error) {
    if (error instanceof HarnessRequestError && error.status === 404) return false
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

type ApprovalPayload = {
  id?: unknown
  command?: unknown
}

/**
 * `POST /api/chat` 的 SSE：把当前后端的 delta/tool/tool-result/approval/error/done
 * 翻译成旧的 HostEvent 事件，边读边写进运行记录，让 store 的 reducer 结构不变。
 */
async function pump(run: CachedRun, prompt: string, sessionId: string | undefined): Promise<void> {
  try {
    const headers = headersOf({ headers: { 'content-type': 'application/json' } })
    if (sessionId !== undefined) headers.set('x-session-id', sessionId)
    const response = await fetch(basePath + '/chat', {
      method: 'POST',
      headers,
      cache: 'no-store',
      signal: run.controller.signal,
      body: JSON.stringify({ message: prompt }),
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

    const openTools: { callId: string; label: string; toolName?: string }[] = []
    let toolCalls = 0
    let approvals = 0
    let sawDone = false
    let hadError = false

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
      if (name === 'delta') {
        if (typeof payload.text === 'string' && payload.text !== '') {
          append(run, { type: 'text', text: payload.text })
        }
        return
      }
      if (name === 'tool') {
        toolCalls += 1
        const label = typeof payload.name === 'string' && payload.name !== '' ? payload.name : '工具调用'
        const callId = `call-${toolCalls}`
        openTools.push({
          callId,
          label,
          ...(typeof payload.name === 'string' ? { toolName: payload.name } : {}),
        })
        append(run, { type: 'activity', label, detail: '', status: 'running', toolName: label, callId })
        return
      }
      if (name === 'tool-result') {
        // 事件里没有调用 id，按发起顺序（FIFO）收尾最早一个未完成的活动调用。
        const open = openTools.shift()
        append(run, {
          type: 'activity',
          label: open?.label ?? '工具结果',
          detail: typeof payload.content === 'string' ? payload.content : '',
          status: payload.isError === true ? 'error' : 'done',
          ...(open?.toolName === undefined ? {} : { toolName: open.toolName }),
          ...(open === undefined ? {} : { callId: open.callId }),
        })
        return
      }
      if (name === 'approval') {
        const approval = payload as ApprovalPayload
        const requestId = typeof approval.id === 'string' && approval.id !== ''
          ? approval.id
          : `approval-${++approvals}`
        const command = typeof approval.command === 'string' ? approval.command : ''
        append(run, {
          type: 'request',
          request: {
            id: requestId,
            status: 'pending',
            kind: 'approval',
            title: '命令审批',
            description: command !== '' ? command : '命令需要确认',
            command,
          },
        })
        return
      }
      if (name === 'error') {
        hadError = true
        const message = typeof payload.message === 'string' && payload.message !== ''
          ? payload.message
          : '运行出错。'
        // 后端可能对同一次失败同时从监听器和 whenIdle 报两次；只留一条。
        const last = run.events[run.events.length - 1]
        if (last !== undefined && last.event.type === 'error' && last.event.message === message) return
        append(run, { type: 'error', message })
        return
      }
      if (name === 'done' && !sawDone) {
        sawDone = true
        append(run, { type: 'done' })
        append(run, { type: 'state', from: 'running', to: 'done' })
      }
    }

    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += value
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

    if (run.finished) return
    if (sawDone) {
      // 事件流里报过错的任务按失败记录，避免界面显示“本轮完成”。
      finish(run, hadError ? 'failed' : 'done')
      return
    }
    append(run, { type: 'error', message: '事件流在没有 done 事件的情况下结束。' })
    append(run, { type: 'done' })
    append(run, { type: 'state', from: 'running', to: 'failed' })
    finish(run, 'failed')
  } catch (error) {
    // 停止已经把记录收尾了；迟到的中止/网络错误不再追加第二个终态。
    if (run.finished) return
    if (run.controller.signal.aborted) {
      append(run, { type: 'state', from: 'running', to: 'stopped', reason: '用户停止' })
      finish(run, 'stopped')
      return
    }
    append(run, {
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
    })
    append(run, { type: 'done' })
    append(run, { type: 'state', from: 'running', to: 'failed' })
    finish(run, 'failed')
  }
}

/**
 * 启动一次运行：立即返回本地运行 id，SSE 在后台写入运行记录。
 * 当前后端按会话推进多轮，所以 `sessionId` 决定消息发到哪个会话。
 */
export async function startHarnessRun(
  workspace: HarnessWorkspace,
  prompt: string,
  options?: 'plan' | HarnessRunOptions,
): Promise<{ id: string }> {
  const settings: HarnessRunOptions = typeof options === 'string' ? { mode: options } : (options ?? {})
  await ensureSession(settings.sessionId)
  const id = crypto.randomUUID()
  const time = Date.now()
  const events: RunEvent[] = []
  const record: HarnessRun = {
    id,
    workspaceId: workspace.id,
    boxId: id,
    cwd: workspace.path,
    model: settings.model ?? defaultModel,
    permission: settings.permission ?? 'ask',
    prompt,
    status: 'running',
    createdAt: time,
    updatedAt: time,
    events,
    transcript: [],
    ...(settings.sessionId === undefined ? {} : { sessionId: settings.sessionId }),
    ...(settings.mode === 'plan' ? { mode: 'plan' as const } : {}),
    ...(settings.reasoningEffort === undefined ? {} : { reasoningEffort: settings.reasoningEffort }),
  }
  const run: CachedRun = {
    record,
    events,
    status: 'running',
    finished: false,
    controller: new AbortController(),
    waiters: new Set(),
  }
  runs.set(id, run)
  append(run, { type: 'run', id })
  append(run, { type: 'state', from: null, to: 'running' })
  void pump(run, prompt, settings.sessionId)
  return { id }
}

export function readHarnessRun(id: string, _signal?: AbortSignal): Promise<HarnessRun> {
  const run = runs.get(id)
  if (run === undefined) return Promise.reject(new Error(`找不到运行记录：${id}。`))
  return Promise.resolve(run.record)
}

export type HarnessRunUsage = ReturnType<typeof summarizeUsage> & {
  cost?: ReturnType<typeof summarizeCost>
}

export async function readHarnessUsage(id: string): Promise<HarnessRunUsage> {
  const run = runs.get(id)
  if (run === undefined) throw new Error(`找不到运行记录：${id}。`)
  // 当前后端的 SSE 不带 usage；token 统计回退到事件流，cost 缺失。
  return { ...summarizeUsage(run.record) }
}

function waitForChange(run: CachedRun, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = (): void => {
      run.waiters.delete(done)
      signal.removeEventListener('abort', done)
      resolve()
    }
    run.waiters.add(done)
    signal.addEventListener('abort', done, { once: true })
  })
}

export async function streamHarnessEvents(
  id: string,
  after: number,
  signal: AbortSignal,
  receive: (rows: RunEvent[]) => void,
): Promise<void> {
  const run = runs.get(id)
  if (run === undefined) throw new Error(`找不到运行记录：${id}。`)
  let cursor = after
  const flush = (): void => {
    const rows = run.events.filter((row) => row.seq > cursor)
    if (rows.length === 0) return
    cursor = rows[rows.length - 1].seq
    receive(rows)
  }
  for (;;) {
    flush()
    if (run.finished) return
    if (signal.aborted) throw new DOMException('事件流已取消。', 'AbortError')
    await waitForChange(run, signal)
  }
}

export async function stopHarnessRun(id: string): Promise<Record<string, never>> {
  const run = runs.get(id)
  // 已经结束的运行没有可中止的动作；重复停止是幂等的。
  if (run !== undefined && !run.finished) {
    run.controller.abort()
    // 中止连接后立刻收尾本地记录，不让界面等网络栈回调才从运行中退出。
    append(run, { type: 'state', from: 'running', to: 'stopped', reason: '用户停止' })
    finish(run, 'stopped')
  }
  return {}
}

export type HarnessResponse = { decision: 'allow-once' | 'deny' } | { answers: Record<string, string> }

/**
 * 回应审批。当前后端只有 `POST /api/approval { id, allow }`：一次运行内的
 * 一次性命令审批。输入类请求（answers）没有对应路由，明确报错。
 */
export async function respondToHarnessRequest(
  _id: string,
  requestId: string,
  response: HarnessResponse,
): Promise<{ resolved?: boolean }> {
  if ('answers' in response) throw new Error('当前后端未接入：回答问题。')
  return request<{ resolved?: boolean }>('/approval', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: requestId, allow: response.decision !== 'deny' }),
  })
}

// —— 旧协议里存在、当前后端没有的路由。明确抛错，不静默假成功。——

/** 重试运行当前后端未接入。 */
export async function retryHarnessRun(_id: string): Promise<{ id: string }> {
  throw new Error('当前后端未接入：重试运行。')
}

/** 运行中途改权限当前后端未接入。 */
export async function updateHarnessPermission(
  _id: string,
  _permission: HarnessPermission,
): Promise<{ id: string; permission: HarnessPermission }> {
  throw new Error('当前后端未接入：运行中更新权限。')
}

export type HarnessPermission = 'ask' | 'workspace' | 'full'

/** 运行分叉当前后端未接入。 */
export async function forkHarnessRun(
  _id: string,
  _messageIndex: number,
  _prompt: string,
  _title?: string,
): Promise<{ id: string }> {
  throw new Error('当前后端未接入：分叉运行。')
}

/** 续跑运行当前后端未接入；继续对话直接发 `/api/chat`。 */
export async function resumeHarnessRun(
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
): Promise<HarnessSessionDetail> {
  throw new Error('当前后端未接入：修改会话。')
}

/** 删除会话当前后端未接入。 */
export async function deleteHarnessSession(_id: string): Promise<HarnessSessionDetail> {
  throw new Error('当前后端未接入：删除会话。')
}
