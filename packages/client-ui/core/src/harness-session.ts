import type {
  ActivityEvent,
  ApprovalPolicy,
  ApprovalStatus,
  Attachment,
  ChatApprovalItem,
  ChatAssistantItem,
  ChatItem,
  ChatToolItem,
  Effort,
  SessionStatus,
  ToolKind,
  ToolRun,
} from './types'
import { attachmentsFromBlocks } from './attachments'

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

/** 一次运行在页面侧的形态；来源只有 `/api/history` 的轮次与 `/api/chat` 的 SSE。 */
export type RunPhase = 'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'interrupted' | 'stopped'

export type RunView = {
  id: string
  prompt: string
  model: string
  status: RunPhase
  createdAt: number
  updatedAt: number
  title?: string
  items: ChatItem[]
  activities: ActivityEvent[]
  /** 页面侧的审批策略/推理档位；历史轮次没有这些信息，省略。 */
  approvalPolicy?: ApprovalPolicy
  effort?: Effort
  /** 该轮模型调用报告的 token；当前后端只在 history 里给出。 */
  usage?: { input: number; output: number }
  /** 该轮输入 token 数，作为上下文占用。 */
  contextUsed?: number
}

/**
 * `/api/chat` 的 SSE 在页面侧的形态；不再经过后端协议事件中间层。
 *
 * `at` 是事件发生时刻：历史回放取 record 事件时间，实时事件省略（归约时取当前
 * 时间）。形状与实时是同一套，区别只在时间来源。
 */
export type PageEvent = { at?: number } & (
  | { type: 'text-delta'; text: string }
  | { type: 'tool-start'; callId: string; name: string; arguments?: string }
  | {
    type: 'tool-result'
    callId: string
    content: string
    isError: boolean
    /** 工具返回的图片附件；工具结果带图片时才有，卡片据此渲染缩略图。 */
    attachments?: Attachment[]
  }
  | { type: 'approval'; id: string; command: string; plan?: string }
  | {
    type: 'assistant-attachments'
    /** 模型回复里的图片附件；有图片时才有。 */
    attachments: Attachment[]
  }
  | { type: 'error'; message: string }
  | { type: 'done' }
  /** 一个新 step 开始：历史回放从 `step/start` 转换而来。 */
  | { type: 'phase'; phase: string; node?: string }
)

/**
 * `/api/history` 轮次里的一条 record 事件；字段与 record 的 `RecordEvent` 一致。
 *
 * 客户端不依赖 `@new-harness/record`，只按 JSON 形状读：`type` 决定怎么翻译，
 * `data` 用局部收窄取字段，未知类型直接跳过。
 */
export type HistoryRecordEvent = {
  seq: number
  time: number
  type: string
  data: unknown
}

/** `GET /api/history` 的轮次摘要（当前后端 TurnSummary 的页面侧形状）。 */
export type HistoryTurn = {
  turn: number
  input: string
  reply?: string
  outcome?: 'completed' | 'failed' | 'cancelled'
  inputTokens?: number
  outputTokens?: number
  /** 该轮的原始 record 事件切片；老会话没有，省略。 */
  events?: readonly HistoryRecordEvent[]
}

export function isHistoryTurn(value: unknown): value is HistoryTurn {
  return value !== null && typeof value === 'object' &&
    typeof (value as { turn?: unknown }).turn === 'number' &&
    typeof (value as { input?: unknown }).input === 'string'
}

export type LiveRunOptions = {
  /** 运行 id；同时作为 chat item id 前缀。 */
  scope: string
  prompt?: string
  time?: number
  active?: boolean
  model?: string
  /** 首条用户消息上的图片附件；实时发送与历史回放共用这个形状。 */
  attachments?: readonly Attachment[]
}

/**
 * 把页面事件归约成一次运行的 items/activities/status。输出形状和旧归约器
 * 一致，但输入直接是页面事件，没有后端协议类型。
 */
export class LiveRunReducer {
  readonly run: RunView
  private active: boolean
  private assistant: ChatAssistantItem | null = null
  private textCount = 0
  private errorCount = 0
  private hadError = false
  private readonly tools = new Map<string, ChatToolItem>()
  /** 当前 step 的阶段；下一个 assistant 气泡创建时带上。 */
  private pendingPhase: { kind: string; node?: string } | undefined

  constructor(options: LiveRunOptions) {
    const time = options.time ?? Date.now()
    this.active = options.active ?? true
    const items: ChatItem[] = []
    if (options.prompt !== undefined) {
      const attachments = options.attachments ?? []
      items.push({
        kind: 'user',
        id: `${options.scope}:user`,
        ts: time,
        text: options.prompt,
        ...(attachments.length === 0 ? {} : { attachments: [...attachments] }),
      })
    }
    this.run = {
      id: options.scope,
      prompt: options.prompt ?? '',
      model: options.model ?? '',
      status: 'running',
      createdAt: time,
      updatedAt: time,
      items,
      activities: [],
    }
  }

  get items(): ChatItem[] {
    return this.run.items
  }

  get activities(): ActivityEvent[] {
    return this.run.activities
  }

  get status(): RunPhase {
    return this.run.status
  }

  get usage(): RunView['usage'] {
    return this.run.usage
  }

  get contextUsed(): number {
    return this.run.contextUsed ?? 0
  }

  apply(events: PageEvent[]): ChatItem[] {
    for (const event of events) this.consume(event)
    this.run.updatedAt = events.at(-1)?.at ?? Date.now()
    return this.run.items
  }

  /** 本地点击审批后同步卡片状态，避免后续快照把卡片改回等待。 */
  resolveApproval(requestId: string, status: ApprovalStatus): void {
    for (const item of this.run.items) {
      if (item.kind === 'approval' && item.approval.id === requestId) {
        item.approval.status = status
        item.approval.resolvedAt = Date.now()
      }
    }
    if (this.run.status === 'waiting') this.run.status = 'running'
  }

  resolveQuestion(requestId: string, answers: string[]): void {
    for (const item of this.run.items) {
      if (item.kind === 'question' && item.question.id === requestId) {
        item.question.status = 'answered'
        item.question.answer = answers
      }
    }
  }

  /** 运行被中止时由运行时收尾。 */
  markStopped(): void {
    this.closeAssistant()
    this.active = false
    this.run.status = 'stopped'
  }

  private closeAssistant(): void {
    if (this.assistant !== null) this.assistant.streaming = false
    this.assistant = null
  }

  private consume(event: PageEvent): void {
    const at = event.at ?? Date.now()
    if (event.type === 'phase') {
      // 阶段边界：结束上一条 assistant 气泡，让下一步的回复带自己的阶段标记。
      this.closeAssistant()
      this.pendingPhase = { kind: event.phase, ...(event.node === undefined ? {} : { node: event.node }) }
      return
    }
    if (event.type === 'text-delta') {
      if (!event.text) return
      if (this.run.status === 'waiting') this.run.status = 'running'
      if (this.assistant !== null) {
        this.assistant.text += event.text
        return
      }
      this.textCount += 1
      const item: ChatAssistantItem = {
        kind: 'assistant',
        id: `${this.run.id}:text:${this.textCount}`,
        ts: at,
        text: event.text,
        streaming: this.active,
        model: this.run.model || undefined,
        ...(this.pendingPhase === undefined ? {} : { phase: this.pendingPhase }),
      }
      this.assistant = item
      this.run.items.push(item)
      return
    }

    if (event.type === 'assistant-attachments') {
      if (event.attachments.length === 0) return
      // 回复只有图片、没有文本时还没有 assistant 气泡：先建一个空正文的气泡，
      // 再把图片挂上去，避免图片丢失。
      if (this.assistant === null) {
        this.textCount += 1
        const item: ChatAssistantItem = {
          kind: 'assistant',
          id: `${this.run.id}:text:${this.textCount}`,
          ts: at,
          text: '',
          streaming: this.active,
          model: this.run.model || undefined,
          ...(this.pendingPhase === undefined ? {} : { phase: this.pendingPhase }),
        }
        this.assistant = item
        this.run.items.push(item)
      }
      this.assistant.attachments = [...(this.assistant.attachments ?? []), ...event.attachments]
      if (this.run.status === 'waiting') this.run.status = 'running'
      return
    }

    if (event.type === 'tool-start') {
      this.closeAssistant()
      const tool: ToolRun = {
        id: event.callId,
        kind: mapToolKind(event.name),
        label: event.name,
        status: 'running',
        startedAt: at,
        ...(event.arguments === undefined ? {} : { input: event.arguments }),
        progress: event.name.startsWith('delegate_') ? 42 : undefined,
      }
      const item: ChatToolItem = {
        kind: 'tool',
        id: `${this.run.id}:tool:${event.callId}`,
        ts: at,
        tool,
      }
      this.tools.set(event.callId, item)
      this.run.items.push(item)
      if (this.run.status === 'waiting') this.run.status = 'running'
      return
    }

    if (event.type === 'tool-result') {
      this.closeAssistant()
      const item = this.tools.get(event.callId)
      const attachments = event.attachments !== undefined && event.attachments.length > 0
        ? [...event.attachments]
        : undefined
      if (item !== undefined) {
        item.tool.status = event.isError ? 'error' : 'done'
        item.tool.output = event.content
        item.tool.endedAt = at
        item.tool.progress = 100
        if (event.isError) item.tool.meta = '失败'
        // 工具返回的图片：卡片里渲染缩略图；没有附件时形状与以前一致。
        if (attachments !== undefined) item.tool.attachments = attachments
      } else {
        // 没有对应的发起事件时仍把结果显示出来，不丢内容。
        const tool: ToolRun = {
          id: event.callId,
          kind: 'mcp',
          label: '工具结果',
          status: event.isError ? 'error' : 'done',
          startedAt: at,
          endedAt: at,
          output: event.content,
          progress: 100,
          ...(attachments === undefined ? {} : { attachments }),
        }
        this.run.items.push({ kind: 'tool', id: `${this.run.id}:tool:${event.callId}`, ts: at, tool })
      }
      if (this.run.status === 'waiting') this.run.status = 'running'
      return
    }

    if (event.type === 'approval') {
      this.closeAssistant()
      // 计划评审与命令审批是同一个事件：带 plan 时渲染成计划卡，计划原文放在
      // command 字段里显示（ApprovalCard 按 toolKind 选择文案与图标）。
      const plan = event.plan
      const approval: ChatApprovalItem = {
        kind: 'approval',
        id: `${this.run.id}:approval:${event.id}`,
        ts: at,
        approval: {
          id: event.id,
          title: plan === undefined ? '命令审批' : '计划评审',
          toolKind: plan === undefined ? 'bash' : 'plan',
          reason: plan === undefined
            ? (event.command !== '' ? event.command : '命令需要确认')
            : 'Agent 提交了计划，等待你的评审',
          command: plan ?? event.command,
          risk: plan === undefined ? 'medium' : 'low',
          status: 'pending',
        },
      }
      // 命令还在运行的卡片会被这次审批挡住；把审批卡片插在它前面，让门禁
      // 显示在它控制的调用之前。
      const previous = this.run.items[this.run.items.length - 1]
      if (previous?.kind === 'tool' && previous.tool.status === 'running') {
        this.run.items.splice(this.run.items.length - 1, 0, approval)
      } else {
        this.run.items.push(approval)
      }
      this.run.status = 'waiting'
      return
    }

    if (event.type === 'error') {
      this.hadError = true
      this.errorCount += 1
      this.run.items.push({
        kind: 'notice',
        id: `${this.run.id}:error:${this.errorCount}`,
        ts: at,
        text: event.message,
        tone: 'error',
      })
      return
    }

    if (event.type === 'done') {
      this.closeAssistant()
      this.active = false
      this.run.status = this.hadError ? 'failed' : 'done'
    }
  }
}

export function itemsFromRun(run: RunView): ChatItem[] {
  return run.items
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
      // 计划评审的 command 字段是整份计划，轨迹里只写「计划」，不把正文塞进一行。
      const subject = item.approval.toolKind === 'plan'
        ? item.approval.title
        : item.approval.command ?? item.approval.title
      events.push({
        id: `${sessionId}-${item.id}`,
        ts: item.ts,
        kind: 'approval',
        label:
          item.approval.status === 'pending'
            ? `等待批准 · ${subject}`
            : `${item.approval.status === 'denied' ? '拒绝' : '批准'} · ${subject}`,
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

function sessionStatus(status: RunPhase): SessionStatus {
  if (status === 'queued' || status === 'running') return 'running'
  if (status === 'waiting') return 'waiting'
  if (status === 'failed' || status === 'interrupted') return 'error'
  return 'idle'
}

export function sessionStatusOf(status: RunPhase): SessionStatus {
  return sessionStatus(status)
}

function statusLabel(status: RunPhase): string {
  if (status === 'queued' || status === 'running') return '运行中'
  if (status === 'waiting') return '等待响应'
  if (status === 'failed') return '运行失败'
  if (status === 'interrupted') return '运行中断'
  if (status === 'stopped') return '已停止'
  return '本轮完成'
}

export function lastEventOf(status: RunPhase): string {
  return statusLabel(status)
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
  approvalPolicy: ApprovalPolicy
  effort: Effort
  /** 不经工具卡片的模型活动（Inspector 轨迹用）。 */
  activities: ActivityEvent[]
}

function chainTitle(chain: RunView[]) {
  const latest = chain[chain.length - 1]
  const titled = latest.title?.trim()
  if (titled) return titled
  const prompt = chain[0].prompt.replace(/\s+/g, ' ').trim()
  if (!prompt) return '新会话'
  return prompt.length > 40 ? `${prompt.slice(0, 40).trimEnd()}…` : prompt
}

/** 合并一个会话的运行链（旧→新）成聊天视图模型。 */
export function sessionFromChain(chain: RunView[]): ChainSession | null {
  if (chain.length === 0) return null
  const ordered = [...chain].sort((a, b) => a.createdAt - b.createdAt)
  const latest = ordered[ordered.length - 1]
  const messages: ChatItem[] = []
  const activities: ActivityEvent[] = []
  const tokens = { input: 0, output: 0 }
  let contextUsed = 0

  for (const run of ordered) {
    messages.push(...run.items)
    activities.push(...run.activities)
    tokens.input += run.usage?.input ?? 0
    tokens.output += run.usage?.output ?? 0
    if ((run.contextUsed ?? 0) > 0) contextUsed = run.contextUsed ?? 0
  }

  return {
    latestRunId: latest.id,
    runChain: ordered.map((run) => run.id),
    messages,
    status: sessionStatus(latest.status),
    title: chainTitle(ordered),
    model: latest.model || ordered[0].model,
    tokens,
    contextUsed,
    contextWindow: CONTEXT_WINDOW,
    createdAt: ordered[0].createdAt,
    updatedAt: latest.updatedAt,
    lastEvent: statusLabel(latest.status),
    approvalPolicy: latest.approvalPolicy ?? 'ask',
    effort: latest.effort ?? 'high',
    activities,
  }
}

export type RunChainOptions = {
  /** 历史轮次没有模型字段；用模型目录里的默认模型补。 */
  model?: string
  /** 递推时间戳的基准；缺省为当前时间。 */
  now?: number
}

/**
 * 取一条历史事件的 data 对象视图。
 * @param event - 历史事件。
 * @returns data 对象；不是对象时为 undefined。
 */
function dataOf(event: HistoryRecordEvent): Record<string, unknown> | undefined {
  return event.data !== null && typeof event.data === 'object'
    ? event.data as Record<string, unknown>
    : undefined
}

/**
 * 该轮实际使用的模型：取第一条 `request/header` 记录的模型名。
 * @param turn - 历史轮次。
 * @param fallback - 没有 header 时（老会话）用的默认模型。
 * @returns 模型名。
 */
function modelOfTurn(turn: HistoryTurn, fallback: string): string {
  for (const event of Array.isArray(turn.events) ? turn.events : []) {
    if (event.type !== 'request/header') continue
    const model = dataOf(event)?.model
    if (typeof model === 'string' && model !== '') return model
  }
  return fallback
}

/**
 * 该轮用户消息上的图片附件：取第一条 `user/message` 的 `blocks`。
 *
 * 历史事件里的图片块只带引用，页面用 `attachmentsFromBlocks` 还原成与实时
 * 发送相同的附件形状；老会话没有 `blocks` 时为空数组。
 * @param turn - 历史轮次。
 * @returns 图片附件；顺序与原块一致。
 */
function userAttachmentsOfTurn(turn: HistoryTurn): Attachment[] {
  for (const event of Array.isArray(turn.events) ? turn.events : []) {
    if (event.type !== 'user/message') continue
    return attachmentsFromBlocks(dataOf(event)?.blocks)
  }
  return []
}

/**
 * 轮次结束结果到页面运行状态的映射。
 * @param outcome - 轮次结果。
 * @returns 运行状态。
 */
function phaseOfTurn(outcome: HistoryTurn['outcome']): RunView['status'] {
  if (outcome === 'failed') return 'failed'
  if (outcome === 'cancelled') return 'stopped'
  return 'done'
}

/**
 * 把一轮的原始 record 事件翻译成页面事件，顺序与实时 SSE 一致：文本、这一条
 * assistant 请求的工具调用，然后是配对的 `tool/result`。
 *
 * 不映射的类型（`turn/*`、`user/message`、`request/header`）直接跳过：
 * 输入文本与状态由调用方从摘要取。`step/start` 转成 `phase` 事件，让历史回放里的
 * assistant 气泡带上构成模式节点；`assistant/attempt` 只在失败时给一条 error
 * 通知——用户自己取消的尝试不是错误，状态已经由轮次结果表达。
 * @param turn - 历史轮次。
 * @returns 页面事件；老会话没有 events 时是空数组。
 */
export function pageEventsFromTurn(turn: HistoryTurn): PageEvent[] {
  const pages: PageEvent[] = []
  let counter = 0
  for (const event of Array.isArray(turn.events) ? turn.events : []) {
    const at = typeof event.time === 'number' ? event.time : undefined
    const data = dataOf(event)
    /**
     * 收一条页面事件；历史时间随事件带上，归约后的 item 时间才不是“刚刚”。
     * @param page - 页面事件。
     */
    const emit = (page: PageEvent): void => {
      if (at !== undefined) page.at = at
      pages.push(page)
    }
    if (event.type === 'step/start') {
      const phase = data?.phase
      if (typeof phase === 'string' && phase !== '') {
        emit({
          type: 'phase',
          phase,
          ...(typeof data?.node === 'string' && data.node !== '' ? { node: data.node } : {}),
        })
      }
      continue
    }
    if (event.type === 'assistant/message') {
      const content = typeof data?.content === 'string' ? data.content : ''
      if (content !== '') emit({ type: 'text-delta', text: content })
      // 回复里的图片块：与实时 `assistant-blocks` 走同一个还原函数，挂在当前
      // assistant 气泡上；有工具调用时先挂图片再发 tool-start，顺序与实时一致。
      const attachments = attachmentsFromBlocks(data?.blocks)
      if (attachments.length > 0) emit({ type: 'assistant-attachments', attachments })
      for (const call of Array.isArray(data?.toolCalls) ? data.toolCalls : []) {
        counter += 1
        const fields = call !== null && typeof call === 'object'
          ? call as Record<string, unknown>
          : {}
        const callId = typeof fields.callId === 'string' && fields.callId !== ''
          ? fields.callId
          : `call-${counter}`
        const name = typeof fields.name === 'string' && fields.name !== '' ? fields.name : '工具调用'
        emit({
          type: 'tool-start',
          callId,
          name,
          ...(typeof fields.arguments === 'string' ? { arguments: fields.arguments } : {}),
        })
      }
      continue
    }
    if (event.type === 'tool/result') {
      counter += 1
      const callId = typeof data?.callId === 'string' && data.callId !== '' ? data.callId : `call-${counter}`
      // 工具结果的图片块还原成与实时相同的附件形状；纯文本结果没有附件。
      const attachments = attachmentsFromBlocks(data?.blocks)
      emit({
        type: 'tool-result',
        callId,
        content: typeof data?.content === 'string' ? data.content : '',
        isError: data?.isError === true,
        ...(attachments.length === 0 ? {} : { attachments }),
      })
      continue
    }
    if (event.type === 'assistant/attempt' && data?.outcome === 'failed') {
      emit({
        type: 'error',
        message: typeof data.error === 'string' && data.error !== '' ? data.error : '模型调用失败。',
      })
    }
  }
  return pages
}

/**
 * 把 `GET /api/history` 的轮次映射成 RunView。历史数据进入页面模型只在这一处。
 *
 * 轮次带 `events` 时用页面事件重放，工具卡/错误/文本与实时到达时同一套归约；
 * 老会话没有事件，退回只回放 input/reply 文本。审批与运行权限不进 record，
 * 历史里没有对应的卡片与档位；被拒绝的命令以失败的工具卡出现。
 */
export function runsFromTurns(sessionId: string, turns: HistoryTurn[], options: RunChainOptions = {}): RunView[] {
  const now = options.now ?? Date.now()
  const fallbackModel = options.model ?? ''
  const total = turns.length
  return turns.map((turn, index) => {
    const id = `turn-${sessionId}-${turn.turn}`
    const model = modelOfTurn(turn, fallbackModel)
    const usage = turn.inputTokens !== undefined || turn.outputTokens !== undefined
      ? { input: turn.inputTokens ?? 0, output: turn.outputTokens ?? 0 }
      : undefined
    const pages = pageEventsFromTurn(turn)
    const attachments = userAttachmentsOfTurn(turn)
    let run: RunView
    if (pages.length > 0) {
      // 有原始事件：交给实时那套归约器，产出与实时一致的 items。起点用切片
      // 第一条事件（turn/start 或 user/message）的时间，链内顺序才有依据。
      const openedAt = typeof turn.events?.[0]?.time === 'number'
        ? turn.events[0]!.time
        : now - (total - index) * 1000
      const reducer = new LiveRunReducer({
        scope: id,
        prompt: turn.input,
        time: openedAt,
        active: false,
        model,
        ...(attachments.length === 0 ? {} : { attachments }),
      })
      reducer.apply(pages)
      run = reducer.run
      // 归约器不填 activities（实时运行也一样）：活动列表由 activityFromItems
      // 从 items 现算，避免同一张工具卡在 Inspector 里出现两次。
      run.status = phaseOfTurn(turn.outcome)
    } else {
      // 老会话只有摘要：按 input/reply 文本回放，时间戳按顺序往过去递推。
      const time = now - (total - index) * 1000
      const items: ChatItem[] = [
        {
          kind: 'user',
          id: `${id}:user`,
          ts: time,
          text: turn.input,
          ...(attachments.length === 0 ? {} : { attachments: [...attachments] }),
        },
      ]
      const reply = typeof turn.reply === 'string' ? turn.reply : ''
      if (reply.trim() !== '') {
        items.push({
          kind: 'assistant',
          id: `${id}:reply`,
          ts: time + 1,
          text: reply,
          streaming: false,
          model: model || undefined,
        })
      }
      run = {
        id,
        prompt: turn.input,
        model,
        status: phaseOfTurn(turn.outcome),
        createdAt: time,
        updatedAt: time + 500,
        items,
        activities: activityFromItems(id, items),
      }
    }
    if (usage !== undefined) {
      run.usage = usage
      run.contextUsed = usage.input
    }
    return run
  })
}

/** 历史轮次的标题：第一轮有内容的输入。 */
export function titleFromTurns(turns: HistoryTurn[]): string {
  const first = turns.find((turn) => turn.input.trim() !== '')
  if (first === undefined) return '新会话'
  const text = first.input.replace(/\s+/g, ' ').trim()
  return text.length > 24 ? `${text.slice(0, 23).trimEnd()}…` : text
}
