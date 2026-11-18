import type { HarnessRun, RunEvent } from '../../../../src/domain/harness'
import type { summarizeCost } from '../../../../src/domain/run-cost'
import type { summarizeUsage } from '../../../../src/domain/run-usage'

const basePath = '/api/harness'

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(basePath + path, { ...options, cache: 'no-store' })
  } catch {
    throw new Error('无法连接本地 Harness 服务。请检查服务是否启动。')
  }
  const body = response.headers.get('content-type')?.includes('application/json')
    ? await response.json()
    : null
  if (!response.ok || !body) {
    throw new Error(body?.error ?? '无法连接本地 Harness 服务。请运行 npm start，并通过本地服务或开发代理打开工作台。')
  }
  return body
}

export type HarnessWorkspace = { id: string; path: string }

export type HarnessServiceStatus =
  | { kind: 'connected'; model: string; accepting: boolean; closing: boolean; storageHealthy: boolean }
  | { kind: 'disconnected' | 'invalid' }

export async function readHarnessServiceStatus(signal: AbortSignal): Promise<HarnessServiceStatus> {
  let response: Response
  try {
    response = await fetch(basePath + '/status', { cache: 'no-store', signal })
  } catch (error) {
    if (signal.aborted) throw error
    return { kind: 'disconnected' }
  }
  if (response.status >= 500) return { kind: 'disconnected' }
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
    return { kind: 'invalid' }
  }
  const body = await response.json().catch(() => null)
  if (body?.schemaVersion !== 1 || typeof body.model !== 'string' ||
      typeof body.accepting !== 'boolean' || typeof body.closing !== 'boolean' ||
      typeof body.storageHealthy !== 'boolean') {
    return { kind: 'invalid' }
  }
  const { model, accepting, closing, storageHealthy } = body
  return { kind: 'connected', model, accepting, closing, storageHealthy }
}

export function bindHarnessWorkspace(id: string, path: string) {
  return request<HarnessWorkspace>('/projects', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id, path }),
  })
}

export async function listHarnessWorkspaces(signal: AbortSignal) {
  const projects = await request<HarnessWorkspace[]>('/projects', { signal })
  return projects.sort((a, b) => a.id.localeCompare(b.id))
}

export type HarnessModelCatalog = {
  schemaVersion: number
  default: { model: string; provider: string }
  primaryRoutes: { name: string; model: string; provider: string }[]
}

export async function listHarnessModels(signal?: AbortSignal) {
  return request<HarnessModelCatalog>('/models', { signal })
}

export type HarnessRunOptions = {
  mode?: 'plan'
  permission?: 'ask' | 'workspace' | 'full'
  reasoningEffort?: 'low' | 'medium' | 'high'
  sessionId?: string
}

export async function startHarnessRun(
  workspace: HarnessWorkspace,
  prompt: string,
  options?: 'plan' | HarnessRunOptions,
) {
  const settings: HarnessRunOptions = typeof options === 'string' ? { mode: options } : (options ?? {})
  return request<{ id: string }>('/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      workspaceId: workspace.id,
      expectedProjectPath: workspace.path,
      boxId: crypto.randomUUID(),
      prompt,
      mode: settings.mode,
      permission: settings.permission ?? 'ask',
      reasoningEffort: settings.reasoningEffort,
      sessionId: settings.sessionId,
    }),
  })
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

export async function listHarnessSessions(
  workspaceId: string,
  options: { includeArchived?: boolean; signal?: AbortSignal } = {},
) {
  const params = new URLSearchParams({ workspaceId })
  if (options.includeArchived) params.set('includeArchived', '1')
  return request<HarnessSessionSummary[]>('/sessions?' + params, { signal: options.signal })
}

export function createHarnessSession(workspaceId: string, title?: string) {
  return request<HarnessSessionDetail>('/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workspaceId, title }),
  })
}

export function readHarnessSession(id: string, signal?: AbortSignal) {
  if (!/^[a-f\d-]{36}$/.test(id)) throw new Error('请输入有效的会话 ID。')
  return request<HarnessSessionDetail>('/sessions/' + id, { signal })
}

export function updateHarnessSession(id: string, patch: { title?: string; pinned?: boolean }) {
  if (!/^[a-f\d-]{36}$/.test(id)) throw new Error('请输入有效的会话 ID。')
  return request<HarnessSessionDetail>('/sessions/' + id, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  })
}

export function deleteHarnessSession(id: string) {
  if (!/^[a-f\d-]{36}$/.test(id)) throw new Error('请输入有效的会话 ID。')
  return request<HarnessSessionDetail>('/sessions/' + id, { method: 'DELETE' })
}

export function retryHarnessRun(id: string) {
  if (!/^[a-f\d-]{36}$/.test(id)) throw new Error('请输入有效的运行 ID。')
  return request<{ id: string }>('/runs/' + id + '/retry', { method: 'POST' })
}

export function forkHarnessRun(id: string, messageIndex: number, prompt: string, title?: string) {
  if (!/^[a-f\d-]{36}$/.test(id)) throw new Error('请输入有效的运行 ID。')
  return request<{ id: string }>('/runs/' + id + '/fork', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messageIndex, prompt, title }),
  })
}

export function readHarnessRun(id: string, signal?: AbortSignal) {
  if (!/^[a-f\d-]{36}$/.test(id)) throw new Error('请输入有效的运行 ID。')
  return request<HarnessRun>('/runs/' + id, { signal })
}

export type HarnessRunUsage = ReturnType<typeof summarizeUsage> & {
  cost?: ReturnType<typeof summarizeCost>
}

export function readHarnessUsage(id: string) {
  return request<HarnessRunUsage>('/runs/' + id + '/usage')
}

export async function streamHarnessEvents(id: string, after: number, signal: AbortSignal, receive: (rows: RunEvent[]) => void) {
  const response = await fetch(`${basePath}/runs/${id}/events?after=${after}`, { signal, cache: 'no-store' })
  if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('application/x-ndjson')) {
    throw new Error('无法读取 Harness 运行事件。')
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let partial = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const lines = (partial + value).split('\n')
      partial = lines.pop() ?? ''
      const rows = lines.filter((line) => line.trim()).map((line) => JSON.parse(line) as RunEvent)
      if (rows.length) receive(rows)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export function steerHarnessRun(id: string, prompt: string) {
  return request<NonNullable<HarnessRun['steering']>[number]>('/runs/' + id + '/steer', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt }),
  })
}

export function stopHarnessRun(id: string) {
  if (!/^[a-f\d-]{36}$/.test(id)) throw new Error('请输入有效的运行 ID。')
  return request<Record<string, never>>('/runs/' + id + '/cancel', { method: 'POST' })
}

export type HarnessResumePreview = {
  eligible: boolean
  blockedReason: string | null
  mode: 'plan' | 'execute'
  canSwitchToExecution?: boolean
  unknownOutcomes: { callId: string; toolName: string; messageIndex: number; targetPath?: string }[] | null
}

export function previewHarnessResume(id: string) {
  return request<HarnessResumePreview>('/runs/' + id + '/resume')
}

export function resumeHarnessRun(id: string, prompt: string, mode?: 'plan' | 'execute') {
  return request<{ id: string }>('/runs/' + id + '/resume', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt, mode }),
  })
}

export type HarnessRunSummary = Pick<
  HarnessRun,
  | 'id'
  | 'workspaceId'
  | 'title'
  | 'prompt'
  | 'status'
  | 'model'
  | 'mode'
  | 'permission'
  | 'reasoningEffort'
  | 'createdAt'
  | 'updatedAt'
  | 'resumedFrom'
> & {
  eventCount?: number
  pending?: { id: string; kind: 'approval' | 'input'; title: string }[]
}

export async function listHarnessRuns(workspaceId: string, signal?: AbortSignal) {
  const query = '?' + new URLSearchParams({ workspaceId })
  return request<HarnessRunSummary[]>('/runs' + query, { signal })
}

export type HarnessRunMatch = { id: string; excerpt: string }

export function searchHarnessRuns(workspaceId: string, q: string, signal: AbortSignal) {
  return request<HarnessRunMatch[]>('/runs/search?' + new URLSearchParams({ workspaceId, q }), { signal })
}

export async function listRecentHarnessRuns(workspaceId: string, signal: AbortSignal) {
  if (!workspaceId.trim()) throw new Error('请输入已绑定的工作区 ID。')
  const query = '?' + new URLSearchParams({ workspaceId })
  await request<{ path: string }>('/project' + query, { signal })
  return (await request<HarnessRunSummary[]>('/runs' + query, { signal })).slice(0, 10)
}

export type HarnessResponse = { decision: 'allow-once' | 'deny' } | { answers: Record<string, string> }

export function respondToHarnessRequest(id: string, requestId: string, response: HarnessResponse) {
  if (!/^[a-f\d-]{36}$/.test(id)) throw new Error('请输入有效的运行 ID。')
  return request<Record<string, never>>('/runs/' + id + '/respond', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId, response }),
  })
}

export type HarnessOutputPage = {
  id: string
  offset: number
  totalChars: number
  text: string
  nextOffset: number | null
}

export function readHarnessOutput(runId: string, outputId: string, offset: number) {
  return request<HarnessOutputPage>(`/runs/${runId}/outputs/${outputId}?offset=${offset}`)
}
