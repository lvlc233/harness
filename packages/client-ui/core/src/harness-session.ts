import type {
  ActivityEvent,
  ApprovalPolicy,
  ApprovalStatus,
  Attachment,
  ChatApprovalItem,
  ChatAssistantItem,
  ChatItem,
  ChatPresentItem,
  ChatToolItem,
  Effort,
  PresentBlock,
  PresentForm,
  SessionStatus,
  ToolKind,
  ToolRun,
} from './types'
import { attachmentsFromBlocks } from './attachments'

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
  /**
   * 这一轮实际在用的方式。
   *
   * 判定会自动换做法，会话头之外没有第二个地方能告诉页面"现在跑的是谁"；这条
   * 只在真有判定帧时写入，历史里由 `mode/decided` 折叠出来，没有判定的轮次省略。
   */
  mode?: string
}

/**
 * `/api/chat` 的 SSE 在页面侧的形态；不再经过后端协议事件中间层。
 *
 * `at` 是事件发生时刻：历史回放取 record 事件时间，实时事件省略（归约时取当前
 * 时间）。形状与实时是同一套，区别只在时间来源。
 */
export type PageEvent = { at?: number } & (
  /**
   * 这一轮的用户正文，来自 `/api/chat` 的 `input` 帧。
   *
   * 斜杠命令在进会话时已经被宿主展开，所以它不是 composer 里的原文：气泡显示的
   * 与记录里留下的是同一份文本，刷新前后才对得上。
   */
  | { type: 'input'; text: string }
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
  | { type: 'present'; by: 'user' | 'agent'; reason: string; form: PresentForm; blocks: PresentBlock[] }
  | {
    type: 'action'
    action: string
    title: string
    args: Record<string, unknown>
    receipt?: string
    result?: unknown
  }
  | {
    type: 'action-failed'
    action?: string
    title?: string
    args?: Record<string, unknown>
    error: string
  }
  | {
    type: 'judge'
    /** 判定给的方式；判定失败时省略。 */
    mode?: string
    /** 这一轮实际开工的方式。 */
    active: string
    /** 换过方式的话，换之前的方式；没换时省略。 */
    switchedFrom?: string
    /** 判定者给的一句人话理由；失败时省略。 */
    reason?: string
    /** 这一轮没能按判定开工的原因；正常开工时省略。 */
    error?: string
  }
  | { type: 'error'; message: string }
  | { type: 'done' }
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
  /** 该轮的原始 record 事件切片；当前服务端必须提供。 */
  events: readonly HistoryRecordEvent[]
}

export function isHistoryTurn(value: unknown): value is HistoryTurn {
  return value !== null && typeof value === 'object' &&
    typeof (value as { turn?: unknown }).turn === 'number' &&
    typeof (value as { input?: unknown }).input === 'string' &&
    Array.isArray((value as { events?: unknown }).events) &&
    (value as { events: unknown[] }).events.length > 0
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
  private presentCount = 0
  private actionCount = 0
  private hadError = false
  private readonly tools = new Map<string, ChatToolItem>()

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

  /**
   * 运行被中止时由运行时收尾。
   *
   * 不只改 run 状态：还没拿到结果的工具、还没回应的审批也在这里落成终态，
   * 否则 runChain 重放（sessionFromChain）会把它们当成仍在运行/等待。
   */
  markStopped(): void {
    this.closeAssistant()
    this.active = false
    this.run.status = 'stopped'
    const now = Date.now()
    for (const item of this.run.items) {
      if (item.kind === 'tool' && item.tool.status === 'running') {
        item.tool.status = 'stopped'
        item.tool.endedAt = now
        item.tool.meta = '已停止'
      } else if (item.kind === 'approval' && item.approval.status === 'pending') {
        item.approval.status = 'cancelled'
        item.approval.resolvedAt = now
      } else if (item.kind === 'question' && item.question.status === 'pending') {
        item.question.status = 'answered'
      } else if (item.kind === 'plan') {
        item.plan.stopped = true
        for (const step of item.plan.steps) {
          if (step.status === 'active') step.status = 'pending'
        }
      }
    }
  }

  private closeAssistant(): void {
    if (this.assistant !== null) this.assistant.streaming = false
    this.assistant = null
  }

  private consume(event: PageEvent): void {
    const at = event.at ?? Date.now()
    if (event.type === 'input') {
      // 用户正文以宿主给的为准：乐观消息里那条是发送前的原文，命令展开后的 prompt
      // 只有宿主知道。没有用户气泡时补一条，顺序仍在回复之前。
      this.run.prompt = event.text
      const existing = this.run.items.find((item) => item.kind === 'user')
      if (existing !== undefined && existing.kind === 'user') {
        existing.text = event.text
      } else {
        this.run.items.unshift({
          kind: 'user',
          id: `${this.run.id}:user`,
          ts: at,
          text: event.text,
        })
      }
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
        // 取消不是失败：loop 用固定前缀写出取消结果，这里照它标成「已停止」，
        // 不把用户主动停止显示成工具报错。
        const cancelled = event.content.startsWith('tool execution cancelled:')
        item.tool.status = cancelled ? 'stopped' : event.isError ? 'error' : 'done'
        item.tool.output = event.content
        item.tool.endedAt = at
        if (cancelled) item.tool.meta = '已停止'
        else if (event.isError) item.tool.meta = '失败'
        // 工具返回的图片：卡片里渲染缩略图；没有附件时形状与以前一致。
        if (attachments !== undefined) item.tool.attachments = attachments
      } else {
        // 没有对应的发起事件时仍把结果显示出来，不丢内容。
        const cancelled = event.content.startsWith('tool execution cancelled:')
        const tool: ToolRun = {
          id: event.callId,
          kind: 'mcp',
          label: '工具结果',
          status: cancelled ? 'stopped' : event.isError ? 'error' : 'done',
          startedAt: at,
          endedAt: at,
          output: event.content,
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

    if (event.type === 'present') {
      // 状态上屏的留痕行：一条不可编辑的记录，块本身由投影层按形态画。
      this.closeAssistant()
      this.presentCount += 1
      this.run.items.push({
        kind: 'present',
        id: `${this.run.id}:present:${this.presentCount}`,
        ts: at,
        present: {
          by: event.by,
          reason: event.reason,
          form: event.form,
          blocks: event.blocks.map((block) => ({ ...block, params: { ...block.params } })),
        },
      })
      if (this.run.status === 'waiting') this.run.status = 'running'
      return
    }

    if (event.type === 'action' || event.type === 'action-failed') {
      // 动作执行的留痕行：一行不可编辑的记录，成功与失败都在这里出现。
      this.closeAssistant()
      this.actionCount += 1
      this.run.items.push({
        kind: 'action',
        id: `${this.run.id}:action:${this.actionCount}`,
        ts: at,
        action: event.type === 'action'
          ? {
            action: event.action,
            title: event.title,
            args: event.args,
            status: 'done',
            ...(event.receipt === undefined ? {} : { receipt: event.receipt }),
            ...(event.result === undefined ? {} : { result: event.result }),
          }
          : {
            action: event.action ?? '',
            title: event.title ?? '',
            ...(event.args === undefined ? {} : { args: event.args }),
            status: 'failed',
            error: event.error,
          },
      })
      if (this.run.status === 'waiting') this.run.status = 'running'
      return
    }

    if (event.type === 'judge') {
      // 判定先说"现在实际在跑的是谁"：换做法之后，会话头之外只有这里能告诉页面
      // 当前方式，界面上的计划开关与方式卡都靠它，不能停在旧方式上。
      this.run.mode = event.active
      // 判定必须看得见，但只在两件事发生时占一行：没按判定开工，或换了做法。
      // 判成“跟现在一样”什么都不说——那本来就不该打断对话。
      if (event.error !== undefined) {
        const text = event.mode === undefined
          ? `这次没法先判断，先按现在的方式接着做。（原因：${event.error}）`
          : `判成 ${event.mode}，但没换过去，先按现在的方式接着做。（原因：${event.error}）`
        this.run.items.push({
          kind: 'notice',
          id: `${this.run.id}:judge:${this.textCount}:${this.run.items.length}`,
          ts: at,
          text,
          tone: 'warning',
        })
        return
      }
      if (event.switchedFrom === undefined) return
      this.run.items.push({
        kind: 'notice',
        id: `${this.run.id}:judge:${this.textCount}:${this.run.items.length}`,
        ts: at,
        text: `换了做法：${event.reason ?? event.mode ?? event.active}`,
        tone: 'info',
      })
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
  contextWindow?: number
  createdAt: number
  updatedAt: number
  lastEvent: string
  approvalPolicy: ApprovalPolicy
  /** 该轮显式选择的推理档位；没有选择时省略。 */
  effort?: Effort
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
    // 停止是页面事实（不是 record 里的事件）：重放时补一条说明，保证 next run
    // 收尾后提示不会消失。id 按 run 固定，重建多次也只有一条。
    if (run.status === 'stopped') {
      messages.push({
        kind: 'notice',
        id: `${run.id}:stopped`,
        ts: run.updatedAt,
        text: '运行已停止',
        tone: 'warning',
      })
    }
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
    createdAt: ordered[0].createdAt,
    updatedAt: latest.updatedAt,
    lastEvent: statusLabel(latest.status),
    approvalPolicy: latest.approvalPolicy ?? 'ask',
    effort: latest.effort,
    activities,
  }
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
 * @returns 模型名。
 */
function modelOfTurn(turn: HistoryTurn): string {
  for (const event of turn.events) {
    if (event.type !== 'request/header') continue
    const model = dataOf(event)?.model
    if (typeof model === 'string' && model !== '') return model
  }
  return ''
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
  for (const event of turn.events) {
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
 * 把 record 里的 `present/action` 负载收成页面事件。
 *
 * 形状是写入方的契约：字段缺失或取值不认识就报错，不按缺省值画一块假的东西。
 * 状态是否存在、壳画不画得出，不在这一层判断——那是收到事件后的投影层。
 * @param data - 事件 data。
 * @returns 页面侧的 present 事件。
 */
export function presentEventOf(data: Record<string, unknown> | undefined): PageEvent {
  if (data === undefined) throw new Error('present/action history event has no data')
  const by = data.by
  if (by !== 'user' && by !== 'agent') {
    throw new Error(`present/action by must be "user" or "agent", got ${JSON.stringify(by)}`)
  }
  const reason = data.reason
  if (typeof reason !== 'string' || reason === '') {
    throw new Error('present/action reason must be a non-empty string')
  }
  const form = data.form
  if (form !== 'inline' && form !== 'focused' && form !== 'ambient') {
    throw new Error(`present/action form is unknown: ${JSON.stringify(form)}`)
  }
  if (!Array.isArray(data.blocks) || data.blocks.length === 0) {
    throw new Error('present/action blocks must be a non-empty array')
  }
  const blocks: PresentBlock[] = data.blocks.map((entry) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('present/action block must be an object')
    }
    const block = entry as Record<string, unknown>
    if (typeof block.state !== 'string' || block.state === '') {
      throw new Error('present/action block needs a non-empty state')
    }
    if (block.params === null || typeof block.params !== 'object' || Array.isArray(block.params)) {
      throw new Error(`present/action block "${block.state}" needs a params object`)
    }
    if (block.lifetime !== 'task' && block.lifetime !== 'session') {
      throw new Error(`present/action block "${block.state}" has an unknown lifetime`)
    }
    if (typeof block.hadContent !== 'boolean') {
      throw new Error(`present/action block "${block.state}" needs a boolean hadContent`)
    }
    if (block.text !== undefined && (typeof block.text !== 'string' || block.text === '')) {
      throw new Error(`present/action block "${block.state}" text must be a non-empty string when present`)
    }
    return {
      state: block.state,
      params: block.params as Record<string, unknown>,
      lifetime: block.lifetime,
      hadContent: block.hadContent,
      ...(block.text === undefined ? {} : { text: block.text as string }),
    }
  })
  return { type: 'present', by, reason, form, blocks }
}

/**
 * 把 record 里的 `action/result` 负载收成页面事件。
 *
 * 形状是写入方的契约：字段缺失或取值不认识就报错，不按缺省值画一条假记录。
 * @param data - 事件 data。
 * @returns 页面侧的动作执行事件。
 */
export function actionEventOf(data: Record<string, unknown> | undefined): PageEvent {
  if (data === undefined) throw new Error('action/result history event has no data')
  const action = data.action
  if (typeof action !== 'string' || action === '') {
    throw new Error('action/result needs a non-empty action id')
  }
  const title = data.title
  if (typeof title !== 'string' || title === '') {
    throw new Error(`action/result "${action}" needs a non-empty title`)
  }
  const args = data.args
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error(`action/result "${action}" needs an args object`)
  }
  if (data.receipt !== undefined && (typeof data.receipt !== 'string' || data.receipt === '')) {
    throw new Error(`action/result "${action}" receipt must be a non-empty string when present`)
  }
  return {
    type: 'action',
    action,
    title,
    args: args as Record<string, unknown>,
    ...(data.receipt === undefined ? {} : { receipt: data.receipt }),
    ...(data.result === undefined ? {} : { result: data.result }),
  }
}

/**
 * 把 record 里的 `action/failed` 负载收成页面事件。
 *
 * 失败行必须有一句原因；动作 id、标题与参数可能没有（协议本身不合法时）。
 * @param data - 事件 data。
 * @returns 页面侧的动作失败事件。
 */
export function actionFailedEventOf(data: Record<string, unknown> | undefined): PageEvent {
  if (data === undefined) throw new Error('action/failed history event has no data')
  const error = data.error
  if (typeof error !== 'string' || error === '') {
    throw new Error('action/failed needs a non-empty error')
  }
  const action = data.action
  if (action !== undefined && (typeof action !== 'string' || action === '')) {
    throw new Error('action/failed action must be a non-empty string when present')
  }
  const title = data.title
  if (title !== undefined && (typeof title !== 'string' || title === '')) {
    throw new Error('action/failed title must be a non-empty string when present')
  }
  const args = data.args
  if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
    throw new Error('action/failed args must be an object when present')
  }
  return {
    type: 'action-failed',
    ...(action === undefined ? {} : { action }),
    ...(title === undefined ? {} : { title }),
    ...(args === undefined ? {} : { args: args as Record<string, unknown> }),
    error,
  }
}

/**
 * 把一条判定（实时 SSE 的 `judge` 帧或记录里的 `mode/decided` 事件）收成页面事件。
 *
 * 两路输入是同一份数据：形状当场校验，缺字段或取值不认识就报错，不画一行假的
 * 判定。`mode` 与 `active` 的关系留给归约器解释——它才决定这行说不说、说什么。
 * @param payload - 判定数据。
 * @returns 页面侧的 judge 事件。
 */
export function judgeEventOf(payload: unknown): PageEvent {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('judge event must be an object')
  }
  const data = payload as Record<string, unknown>
  const active = data.active
  if (typeof active !== 'string' || active === '') {
    throw new Error('judge event needs the mode that is actually running')
  }
  /**
   * 取一个可选的字符串字段。
   * @param key - 字段名。
   * @returns 该字段；没写时为 undefined。
   */
  const optional = (key: string): string | undefined => {
    const field = data[key]
    if (field === undefined) return undefined
    if (typeof field !== 'string' || field === '') {
      throw new Error(`judge event ${key} must be a non-empty string when present`)
    }
    return field
  }
  const mode = optional('mode')
  const reason = optional('reason')
  const error = optional('error')
  const switchedFrom = optional('switchedFrom')
  if (mode === undefined && error === undefined) {
    throw new Error('judge event needs either a mode or an error')
  }
  if (switchedFrom !== undefined && switchedFrom === active) {
    throw new Error('judge event switchedFrom must differ from the mode that is running')
  }
  return {
    type: 'judge',
    ...(mode === undefined ? {} : { mode }),
    active,
    ...(switchedFrom === undefined ? {} : { switchedFrom }),
    ...(reason === undefined ? {} : { reason }),
    ...(error === undefined ? {} : { error }),
  }
}

/**
 * 把一轮的原始 record 事件翻译成页面事件，顺序与实时 SSE 一致：文本、这一条
 * assistant 请求的工具调用，然后是配对的 `tool/result`。
 *
 * 不映射的类型（`turn/*`、`user/message`、`request/header`、`step/start`）直接跳过：
 * 输入文本与状态由调用方从摘要取。`assistant/attempt` 只在“这一步没有成功调用”
 * 时给一条 error 通知——重试或 fallback 已经在同一步恢复时，前面失败的 attempt
 * 不该变成一张错误卡；用户自己取消的尝试也不是错误，状态由轮次结果表达。
 * present 的接受写一条记录行，拒绝写一条可见的失败。`mode/decided` 与实时
 * `judge` 帧走同一个解析，所以刷新前后那一行是同一条。
 * @param turn - 历史轮次。
 * @returns 页面事件；老会话没有 events 时是空数组。
 */
export function pageEventsFromTurn(turn: HistoryTurn): PageEvent[] {
  const events = Array.isArray(turn.events) ? turn.events : []
  // 先扫一遍：哪些步在重试/fallback 后最终成功。失败 attempt 的错误通知按步抑制。
  const completedSteps = new Set<number>()
  for (const event of events) {
    if (event.type !== 'assistant/attempt') continue
    const data = dataOf(event)
    if (data?.outcome === 'completed' && typeof data.step === 'number') completedSteps.add(data.step)
  }
  const pages: PageEvent[] = []
  for (const event of events) {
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
    if (event.type === 'assistant/message') {
      const content = typeof data?.content === 'string' ? data.content : ''
      if (content !== '') emit({ type: 'text-delta', text: content })
      // 回复里的图片块：与实时 `assistant-blocks` 走同一个还原函数，挂在当前
      // assistant 气泡上；有工具调用时先挂图片再发 tool-start，顺序与实时一致。
      const attachments = attachmentsFromBlocks(data?.blocks)
      if (attachments.length > 0) emit({ type: 'assistant-attachments', attachments })
      for (const call of Array.isArray(data?.toolCalls) ? data.toolCalls : []) {
        const fields = call !== null && typeof call === 'object'
          ? call as Record<string, unknown>
          : {}
        if (typeof fields.callId !== 'string' || fields.callId === '') {
          throw new Error('tool call history event is missing callId')
        }
        const callId = fields.callId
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
    if (event.type === 'present/action') {
      emit(presentEventOf(data))
      continue
    }
    if (event.type === 'mode/decided') {
      emit(judgeEventOf(data))
      continue
    }
    if (event.type === 'present/failed') {
      const error = typeof data?.error === 'string' && data.error !== '' ? data.error : 'present 失败'
      emit({ type: 'error', message: `present 失败：${error}` })
      continue
    }
    if (event.type === 'action/result') {
      emit(actionEventOf(data))
      continue
    }
    if (event.type === 'action/failed') {
      emit(actionFailedEventOf(data))
      continue
    }
    if (event.type === 'tool/result') {
      if (typeof data?.callId !== 'string' || data.callId === '') {
        throw new Error('tool result history event is missing callId')
      }
      const callId = data.callId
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
      // 同一步已经出现过成功调用（重试/fallback 恢复）：这次失败不是最终结果。
      if (typeof data.step === 'number' && completedSteps.has(data.step)) continue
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
 * 每一轮都必须带 `events`；用与实时到达相同的页面事件归约器重放工具卡、错误与
 * 文本。审批与运行权限不进 record，历史里没有对应的卡片与档位；被拒绝的命令
 * 以失败的工具卡出现。
 */
export function runsFromTurns(sessionId: string, turns: HistoryTurn[]): RunView[] {
  return turns.map((turn) => {
    if (!Array.isArray(turn.events) || turn.events.length === 0) {
      throw new Error(`history turn ${turn.turn} must include events`)
    }
    const id = `turn-${sessionId}-${turn.turn}`
    const model = modelOfTurn(turn)
    const usage = turn.inputTokens !== undefined || turn.outputTokens !== undefined
      ? { input: turn.inputTokens ?? 0, output: turn.outputTokens ?? 0 }
      : undefined
    const pages = pageEventsFromTurn(turn)
    const attachments = userAttachmentsOfTurn(turn)
    const openedAt = turn.events[0]!.time
    const reducer = new LiveRunReducer({
      scope: id,
      prompt: turn.input,
      time: openedAt,
      active: false,
      model,
      ...(attachments.length === 0 ? {} : { attachments }),
    })
    reducer.apply(pages)
    const run = reducer.run
    // 归约器不填 activities（实时运行也一样）：活动列表由 activityFromItems
    // 从 items 现算，避免同一张工具卡在 Inspector 里出现两次。
    run.status = phaseOfTurn(turn.outcome)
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
