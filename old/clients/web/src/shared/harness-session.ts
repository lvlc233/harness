import type { HarnessRun, RunEvent, RunStatus } from '../../../../src/contract/harness'
import type { HostEvent } from '../../../../src/contract/protocol'
import type {
  ActivityEvent,
  ApprovalStatus,
  AskQuestion,
  ChatApprovalItem,
  ChatAssistantItem,
  ChatItem,
  ChatQuestionItem,
  ChatReasoningItem,
  ChatToolItem,
  Effort,
  PermissionMode,
  SessionStatus,
  ToolKind,
  ToolStatus,
  ToolRun,
} from './types'

export const CONTEXT_WINDOW = 128000

const toolKinds: Record<string, ToolKind> = {
  list: 'read',
  stat: 'read',
  read: 'read',
  read_output: 'read',
  search_output: 'read',
  read_resource: 'read',
  list_resources: 'read',
  search_resources: 'read',
  list_skills: 'read',
  read_skill: 'read',
  glob: 'glob',
  search: 'grep',
  write: 'write',
  mkdir: 'write',
  edit: 'edit',
  terminal: 'bash',
  start_job: 'bash',
  list_jobs: 'bash',
  web_fetch: 'web',
  get_plan: 'todo',
  update_plan: 'todo',
  ask_user: 'todo',
}

export function mapToolKind(toolName: string | undefined): ToolKind {
  if (!toolName) return 'mcp'
  if (toolKinds[toolName]) return toolKinds[toolName]
  if (toolName.startsWith('delegate_')) return 'subagent'
  return 'mcp'
}

function prettifyModelId(id: string) {
  return id
    .split(/[-_./]+/)
    .filter(Boolean)
    .map((part) => {
      if (/^\d/.test(part)) return part
      if (part === 'gpt' || part === 'api') return part.toUpperCase()
      return part[0].toUpperCase() + part.slice(1)
    })
    .join(' ')
}

export function displayModelName(id: string): string {
  if (!id) return ''
  if (id === 'deepseek-v4.1-flash') return 'DeepSeek V4.1 Flash'
  if (id === 'deepseek-flash') return 'DeepSeek Flash'
  return prettifyModelId(id)
}

type Detail = Record<string, unknown>

type RequestCard = Extract<HostEvent, { type: 'request' }>['request']

function parseDetail(detail: string | undefined): Detail | null {
  if (!detail) return null
  try {
    const parsed: unknown = JSON.parse(detail)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Detail) : null
  } catch {
    return null
  }
}

function targetFromDetail(detail: string | undefined): string | undefined {
  const parsed = parseDetail(detail)
  if (!parsed) return undefined
  const keys = ['path', 'file_path', 'filePath', 'target', 'command', 'pattern', 'query', 'url', 'name', 'title']
  for (const key of keys) {
    const value = parsed[key]
    if (typeof value === 'string' && value.trim()) {
      const text = value.replace(/\s+/g, ' ').trim()
      return text.length > 120 ? `${text.slice(0, 119)}…` : text
    }
    if (Array.isArray(value) && value.every((entry) => typeof entry === 'string') && value.length > 0) {
      return value.join(' ')
    }
  }
  return undefined
}

type UsageSample = { inputTokens: number; outputTokens: number; totalTokens: number }

function usageFromDetail(detail: string | undefined): UsageSample | null {
  const parsed = parseDetail(detail)
  if (!parsed) return null
  const input = parsed.inputTokens
  const output = parsed.outputTokens
  const total = parsed.totalTokens
  if (typeof input !== 'number' || typeof output !== 'number') return null
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: typeof total === 'number' ? total : input + output,
  }
}

function toolStatus(status: 'running' | 'done' | 'error' | 'unknown'): ToolStatus {
  return status === 'running' ? 'running' : status === 'error' ? 'error' : 'done'
}

function approvalToolKind(title: string): ToolKind {
  const match = /允许本次\s+(\S+)\s+操作/.exec(title)
  return match ? mapToolKind(match[1]) : 'bash'
}

function closeAssistant(item: ChatAssistantItem | null) {
  if (item) item.streaming = false
}

export type RunItemReducerOptions = {
  scope?: string
  prompt?: string
  time?: number
  active?: boolean
  model?: string
}

/**
 * Turns a run event stream into chat items. The same reducer serves live
 * streaming and finished records, so replaying a record yields the same items
 * the user saw while it was running.
 */
export class RunItemReducer {
  readonly items: ChatItem[] = []
  readonly tokens = { input: 0, output: 0 }
  readonly internalActivities: ActivityEvent[] = []
  contextUsed = 0

  private readonly scope: string
  private readonly model: string | undefined
  private active: boolean
  private assistant: ChatAssistantItem | null = null
  private readonly messages = new Map<string, ChatAssistantItem>()
  private lastSequence = 0
  private reasoning: ChatReasoningItem | null = null
  private reasoningStartedAt = 0
  private readonly tools = new Map<string, ChatToolItem>()
  private readonly resolvedRequests = new Map<string, RequestCard>()

  constructor(options: RunItemReducerOptions = {}) {
    this.scope = options.scope ?? 'run'
    this.model = options.model
    this.active = options.active ?? true
    if (options.prompt !== undefined) {
      this.items.push({
        kind: 'user',
        id: `${this.scope}:user`,
        ts: options.time ?? Date.now(),
        text: options.prompt,
      })
    }
  }

  apply(rows: RunEvent[]): ChatItem[] {
    rows = rows.filter(row => row.seq > this.lastSequence)
    // A request is emitted twice (pending, then resolved). Collect resolved
    // versions first so the card keeps the pending event's position.
    for (const row of rows) {
      if (row.event.type === 'request' && row.event.request.status !== 'pending') {
        this.resolvedRequests.set(row.event.request.id, row.event.request)
        this.refreshResolvedRequest(row.event.request, row.time)
      }
    }
    for (const row of rows) {
      if (row.seq <= this.lastSequence) continue
      this.consume(row.event, row.time, row.seq)
      this.lastSequence = row.seq
    }
    return this.items
  }

  private refreshResolvedRequest(request: RequestCard, time: number) {
    if (request.kind === 'approval') {
      for (const item of this.items) {
        if (item.kind === 'approval' && item.approval.id === request.id) {
          item.approval.status =
            request.status === 'expired' || request.decision === 'deny' ? 'denied' : 'approved'
          item.approval.resolvedAt = time
        }
      }
      return
    }
    for (const item of this.items) {
      if (item.kind === 'question' && item.question.id === request.id) {
        item.question.status = 'answered'
        item.question.answer = request.answers ? Object.values(request.answers) : undefined
      }
    }
  }

  /** Mirrors a local decision so later stream flushes do not revert the card. */
  resolveApproval(requestId: string, status: ApprovalStatus) {
    for (const item of this.items) {
      if (item.kind === 'approval' && item.approval.id === requestId) {
        item.approval.status = status
        item.approval.resolvedAt = Date.now()
      }
    }
  }

  resolveQuestion(requestId: string, answers: string[]) {
    for (const item of this.items) {
      if (item.kind === 'question' && item.question.id === requestId) {
        item.question.status = 'answered'
        item.question.answer = answers
      }
    }
  }

  private closeAssistant() {
    closeAssistant(this.assistant)
    this.assistant = null
  }

  private closeReasoning(endTime?: number) {
    if (!this.reasoning) return
    const end = endTime ?? Date.now()
    this.reasoning.durationSec = Math.max(1, Math.round((end - this.reasoningStartedAt) / 1000))
    this.reasoning.streaming = false
    this.reasoning = null
  }

  private consume(event: HostEvent, time: number, seq: number) {
    if (event.type === 'message') {
      if (event.status === 'started') {
        this.closeAssistant()
        this.closeReasoning(time)
        return
      }
      this.closeReasoning(time)
      const existing = this.messages.get(event.messageId)
      if (existing) {
        if (event.text !== undefined) existing.text = event.text
        existing.streaming = false
      } else if (event.text) {
        const item: ChatAssistantItem = {
          kind: 'assistant', id: `${this.scope}:message:${event.messageId}`,
          ts: time, text: event.text, streaming: false, model: this.model,
        }
        this.messages.set(event.messageId, item)
        this.items.push(item)
      }
      this.closeAssistant()
      return
    }
    if (event.type === 'reasoning') {
      if (!event.text) return
      if (this.reasoning) {
        this.reasoning.text += event.text
        return
      }
      this.closeAssistant()
      const item: ChatReasoningItem = {
        kind: 'reasoning',
        id: `${this.scope}:reasoning:${seq}`,
        ts: time,
        text: event.text,
        streaming: this.active,
      }
      this.reasoning = item
      this.reasoningStartedAt = time
      this.items.push(item)
      return
    }

    if (this.reasoning) this.closeReasoning(time)

    if (event.type === 'text') {
      if (!event.text) return
      const existing = event.messageId ? this.messages.get(event.messageId) : undefined
      if (existing) {
        existing.text += event.text
        this.assistant = existing
        return
      }
      if (this.assistant) {
        this.assistant.text += event.text
        return
      }
      const item: ChatAssistantItem = {
        kind: 'assistant',
        id: event.messageId ? `${this.scope}:message:${event.messageId}` : `${this.scope}:text:${seq}`,
        ts: time,
        text: event.text,
        streaming: this.active,
        model: this.model,
      }
      this.assistant = item
      if (event.messageId) this.messages.set(event.messageId, item)
      this.items.push(item)
      return
    }

    this.closeAssistant()

    if (event.type === 'activity') {
      this.trackUsage(event)
      if (event.toolName) this.upsertTool(event, time, seq)
      else this.recordInternalActivity(event, time, seq)
      return
    }

    if (event.type === 'request') {
      const resolved = this.resolvedRequests.get(event.request.id)
      if (!resolved && !this.active) return
      this.pushRequest(resolved ?? event.request, time)
      return
    }

    if (event.type === 'error') {
      this.items.push({
        kind: 'notice',
        id: `${this.scope}:error:${seq}`,
        ts: time,
        text: event.message,
        tone: 'error',
      })
      return
    }

    if (event.type === 'done') this.active = false
  }

  private recordInternalActivity(
    event: Extract<HostEvent, { type: 'activity' }>,
    time: number,
    seq: number,
  ) {
    this.internalActivities.push({
      id: `${this.scope}:activity:${seq}`,
      ts: time,
      kind: 'system',
      label: event.label,
      detail: event.detail || undefined,
      durationMs: event.durationMs,
      status: event.status === 'running' ? 'running' : event.status === 'error' ? 'error' : 'done',
    })
  }

  private trackUsage(event: Extract<HostEvent, { type: 'activity' }>) {
    if (!/token usage/i.test(event.label)) return
    const usage = usageFromDetail(event.detail)
    if (!usage || usage.inputTokens <= 0) return
    // Input tokens are cumulative across model steps; output tokens are per step.
    this.tokens.input = Math.max(this.tokens.input, usage.inputTokens)
    this.tokens.output += usage.outputTokens
    this.contextUsed = usage.totalTokens
  }

  private upsertTool(event: Extract<HostEvent, { type: 'activity' }>, time: number, seq: number) {
    const key = event.callId ?? `${this.scope}:activity:${seq}`
    const status = toolStatus(event.status)
    const existing = this.tools.get(key)
    if (existing) {
      existing.tool.status = status
      if (status === 'running') {
        if (event.detail) existing.tool.input = event.detail
      } else if (event.detail) {
        existing.tool.output = event.detail
        existing.tool.meta = status === 'error' ? '失败' : existing.tool.meta
      }
      if (event.durationMs !== undefined) existing.tool.endedAt = existing.tool.startedAt + event.durationMs
      if (status !== 'running') existing.tool.progress = 100
      const target = targetFromDetail(event.detail)
      if (target && !existing.tool.target) existing.tool.target = target
      return
    }

    const tool: ToolRun = {
      id: key,
      kind: mapToolKind(event.toolName),
      label: event.toolName ?? event.label.split(' · ')[0],
      target: targetFromDetail(event.detail),
      status,
      startedAt: time,
      endedAt: event.durationMs === undefined ? undefined : time + event.durationMs,
      input: status === 'running' ? event.detail : undefined,
      output: status === 'running' ? undefined : event.detail,
      progress: status === 'running' ? (event.toolName?.startsWith('delegate_') ? 42 : undefined) : 100,
    }
    const item: ChatToolItem = { kind: 'tool', id: `${this.scope}:tool:${key}`, ts: time, tool }
    this.tools.set(key, item)
    this.items.push(item)
  }

  private pushRequest(request: Extract<HostEvent, { type: 'request' }>['request'], time: number) {
    const id = `${this.scope}:request:${request.id}`
    if (this.items.some((item) => item.id === id)) return

    if (request.kind === 'approval') {
      const approval: ChatApprovalItem['approval'] = {
        id: request.id,
        title: request.title,
        toolKind: approvalToolKind(request.title),
        reason: request.description,
        command: request.command,
        risk: 'medium',
        status:
          request.status === 'pending'
            ? 'pending'
            : request.decision === 'deny'
              ? 'denied'
              : request.status === 'expired'
                ? 'denied'
                : 'approved',
      }
      const approvalItem: ChatApprovalItem = { kind: 'approval', id, ts: time, approval }
      // The service starts the gated tool activity before emitting the request;
      // show the approval card above that still-running tool card so the gate
      // reads before the call it controls.
      const previous = this.items[this.items.length - 1]
      if (previous?.kind === 'tool' && previous.tool.status === 'running') {
        this.items.splice(this.items.length - 1, 0, approvalItem)
      } else {
        this.items.push(approvalItem)
      }
      return
    }

    const field = request.fields[0]
    const answers = request.answers
    const question: AskQuestion = {
      id: request.id,
      fieldId: field?.id,
      question: field?.label ?? request.title,
      hint: request.description,
      options: (field?.options ?? []).map((option) => ({ label: option.label })),
      status: request.status === 'pending' ? 'pending' : 'answered',
      answer: request.status === 'pending' || !answers ? undefined : Object.values(answers),
    }
    const item: ChatQuestionItem = { kind: 'question', id, ts: time, question }
    this.items.push(item)
  }
}

function isActiveStatus(status: RunStatus) {
  return status === 'queued' || status === 'running' || status === 'waiting'
}

function reduceRun(run: HarnessRun) {
  const reducer = new RunItemReducer({
    scope: run.id,
    prompt: run.prompt,
    time: run.createdAt,
    active: isActiveStatus(run.status),
    model: run.model,
  })
  reducer.apply(run.events)
  if (run.status === 'stopped' && !reducer.items.some((item) => item.kind === 'notice' && /停止/.test(item.text))) {
    reducer.items.push({
      kind: 'notice',
      id: `${run.id}:stopped`,
      ts: run.updatedAt,
      text: '运行已停止',
      tone: 'warning',
    })
  }
  return {
    items: reducer.items,
    tokens: reducer.tokens,
    contextUsed: reducer.contextUsed,
    internalActivities: reducer.internalActivities,
  }
}

export function itemsFromRun(run: HarnessRun): ChatItem[] {
  return reduceRun(run).items
}

export function activityFromItems(sessionId: string, items: ChatItem[]): ActivityEvent[] {
  const events: ActivityEvent[] = []
  if (items.length === 0) return events
  events.push({
    id: `${sessionId}-start`,
    ts: items[0].ts,
    kind: 'run',
    label: '会话开始',
    status: 'done',
  })
  for (const item of items) {
    if (item.kind === 'tool') {
      events.push({
        id: `${sessionId}-${item.id}`,
        ts: item.tool.startedAt,
        kind: item.tool.kind === 'subagent' ? 'subagent' : 'tool',
        label: `${item.tool.label}${item.tool.target ? ` · ${item.tool.target}` : ''}`,
        durationMs: item.tool.endedAt ? item.tool.endedAt - item.tool.startedAt : undefined,
        status:
          item.tool.status === 'running'
            ? 'running'
            : item.tool.status === 'error'
              ? 'error'
              : item.tool.status === 'waiting'
                ? 'waiting'
                : 'done',
      })
    } else if (item.kind === 'approval') {
      events.push({
        id: `${sessionId}-${item.id}`,
        ts: item.ts,
        kind: 'approval',
        label:
          item.approval.status === 'pending'
            ? `等待批准 · ${item.approval.command ?? item.approval.title}`
            : `${item.approval.status === 'denied' ? '拒绝' : '批准'} · ${item.approval.command ?? item.approval.title}`,
        status:
          item.approval.status === 'pending'
            ? 'waiting'
            : item.approval.status === 'denied'
              ? 'error'
              : 'done',
      })
    } else if (item.kind === 'question') {
      events.push({
        id: `${sessionId}-${item.id}`,
        ts: item.ts,
        kind: 'approval',
        label:
          item.question.status === 'pending'
            ? `等待选择 · ${item.question.question}`
            : `已选择 · ${(item.question.answer ?? []).join(' / ')}`,
        status: item.question.status === 'pending' ? 'waiting' : 'done',
      })
    } else if (item.kind === 'plan') {
      events.push({
        id: `${sessionId}-${item.id}`,
        ts: item.ts,
        kind: 'plan',
        label: `生成计划 · ${item.plan.title}`,
        status: 'done',
      })
    } else if (item.kind === 'notice') {
      events.push({
        id: `${sessionId}-${item.id}`,
        ts: item.ts,
        kind: 'system',
        label: item.text,
        status: item.tone === 'error' ? 'error' : 'done',
      })
    }
  }
  return events
}

export type ChainSession = {
  latestRunId: string
  runChain: string[]
  messages: ChatItem[]
  status: SessionStatus
  title: string
  model: string
  tokens: { input: number; output: number }
  contextUsed: number
  contextWindow: number
  createdAt: number
  updatedAt: number
  lastEvent: string
  permission: PermissionMode
  effort: Effort
  /** Internal model activities (no tool cards) for the Inspector trail. */
  activities: ActivityEvent[]
}

function sessionStatus(status: RunStatus): SessionStatus {
  if (status === 'queued' || status === 'running') return 'running'
  if (status === 'waiting') return 'waiting'
  if (status === 'failed' || status === 'interrupted') return 'error'
  return 'idle'
}

export function sessionStatusOf(status: RunStatus): SessionStatus {
  return sessionStatus(status)
}

function statusLabel(status: RunStatus): string {
  if (status === 'queued' || status === 'running') return '运行中'
  if (status === 'waiting') return '等待响应'
  if (status === 'failed') return '运行失败'
  if (status === 'interrupted') return '运行中断'
  if (status === 'stopped') return '已停止'
  return '本轮完成'
}

export function lastEventOf(status: RunStatus): string {
  return statusLabel(status)
}

export function effortOf(value: string | undefined): Effort {
  return value === 'low' || value === 'medium' || value === 'high' ? value : 'high'
}

export function permissionOf(value: HarnessRun['permission'] | undefined): PermissionMode {
  return value === 'workspace' ? 'auto' : value === 'full' ? 'full' : 'ask'
}

function chainTitle(chain: HarnessRun[]) {
  const latest = chain[chain.length - 1]
  const titled = latest.title?.trim()
  if (titled) return titled
  const prompt = chain[0].prompt.replace(/\s+/g, ' ').trim()
  if (!prompt) return '新会话'
  return prompt.length > 40 ? `${prompt.slice(0, 40).trimEnd()}…` : prompt
}

/** Merges one session's run chain (oldest first) into the chat view model. */
export function sessionFromChain(chain: HarnessRun[]): ChainSession | null {
  if (chain.length === 0) return null
  const ordered = [...chain].sort((a, b) => a.createdAt - b.createdAt)
  const latest = ordered[ordered.length - 1]
  const messages: ChatItem[] = []
  const activities: ActivityEvent[] = []
  const tokens = { input: 0, output: 0 }
  let contextUsed = 0

  for (const run of ordered) {
    const reduced = reduceRun(run)
    messages.push(...reduced.items)
    activities.push(...reduced.internalActivities)
    tokens.input += reduced.tokens.input
    tokens.output += reduced.tokens.output
    if (reduced.contextUsed > 0) contextUsed = reduced.contextUsed
  }

  return {
    latestRunId: latest.id,
    runChain: ordered.map((run) => run.id),
    messages,
    status: sessionStatus(latest.status),
    title: chainTitle(ordered),
    model: latest.model ?? ordered[0].model,
    tokens,
    contextUsed,
    contextWindow: CONTEXT_WINDOW,
    createdAt: ordered[0].createdAt,
    updatedAt: latest.updatedAt,
    lastEvent: statusLabel(latest.status),
    permission: permissionOf(latest.permission),
    effort: effortOf(latest.reasoningEffort),
    activities,
  }
}
