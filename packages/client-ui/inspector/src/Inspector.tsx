import { Fragment, useEffect, useMemo, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Bot,
  Brain,
  Camera,
  CheckCircle2,
  ChevronRight,
  CircleDashed,
  FileMinus2,
  FilePenLine,
  FilePlus2,
  FileText,
  Files,
  Gauge,
  GitCompareArrows,
  Layers,
  Loader2,
  Minimize2,
  RotateCcw,
  Route,
  ShieldCheck,
  Wrench,
  X,
} from 'lucide-react'
import { contextSegmentsFor, useUIStore } from '@new-harness/client-ui-core/store'
import {
  basename,
  clockTime,
  compactNumber,
  formatDurationMs,
  formatTokens,
  money,
  relativeTime,
  statusLabel,
  totalDiff,
} from '@new-harness/client-ui-core/format'
import type { ActivityEvent, Session } from '@new-harness/client-ui-core/types'
import type { WorkbenchProjection } from '@new-harness/client-ui-core/workbench'
import {
  listSubagents,
  readHarnessTrace,
  stopSubagent,
} from '@new-harness/client-ui-core/harness-runtime'
import type { HarnessTracePayload, HarnessTraceSpan, SubagentSummary } from '@new-harness/client-ui-core/harness-runtime'
import { defaultSelection, detailOf, findSpan, flattenTrace, timingOf, traceViewState } from './trace.ts'
import { AgentTree } from './agent-tree.tsx'

const tabDefs = [
  { id: 'activity' as const, label: '活动', icon: Activity },
  { id: 'trace' as const, label: '轨迹', icon: Route },
  { id: 'files' as const, label: '文件', icon: Files },
  { id: 'changes' as const, label: '变更', icon: GitCompareArrows },
  { id: 'context' as const, label: '上下文', icon: Gauge },
  { id: 'subagents' as const, label: '子代理', icon: Bot },
]

export function Inspector({ workbench }: { workbench: WorkbenchProjection }) {
  const storedTab = useUIStore((state) => state.inspectorTab)
  const setTab = useUIStore((state) => state.setInspectorTab)
  const setOpen = useUIStore((state) => state.setInspectorOpen)
  const sessions = useUIStore((state) => state.sessions)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const session = sessions.find((entry) => entry.id === activeSessionId)
  // 页签集合由工作台投影决定：切换会话后旧页签可能已不成立，落回第一个可用页签。
  const tab = workbench.inspectorTabs.includes(storedTab) ? storedTab : workbench.inspectorTabs[0]

  useEffect(() => {
    if (window.innerWidth > 1240) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setOpen(false)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [setOpen])

  if (!session) return null

  return (
    <aside className="inspector" aria-label="运行观测">
      <header className="inspector-head">
        <nav className="inspector-tabs" role="tablist">
          {tabDefs.filter((def) => workbench.inspectorTabs.includes(def.id)).map((def) => {
            const Icon = def.icon
            return (
              <button
                type="button"
                key={def.id}
                className="inspector-tab"
                data-active={tab === def.id}
                onClick={() => setTab(def.id)}
                role="tab"
                aria-selected={tab === def.id}
              >
                <Icon size={12} />
                {def.label}
              </button>
            )
          })}
        </nav>
        <button type="button" className="icon-btn sm" onClick={() => setOpen(false)} aria-label="关闭运行面板">
          <X size={14} />
        </button>
      </header>
      <div className="inspector-body">
        {tab === 'activity' && <ActivityTab session={session} />}
        {tab === 'trace' && <TraceTab session={session} />}
        {tab === 'files' && <FilesTab session={session} />}
        {tab === 'changes' && <ChangesTab session={session} />}
        {tab === 'context' && <ContextTab session={session} />}
        {tab === 'subagents' && <SubagentsTab />}
      </div>
    </aside>
  )
}

function useRunClock(session: Session) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (session.status !== 'running') return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [session.status])
  return session.runStartedAt ? Math.max(0, Math.floor((now - session.runStartedAt) / 1000)) : 0
}

function RunSummary({ session }: { session: Session }) {
  const elapsed = useRunClock(session)
  const models = useUIStore((state) => state.models)
  const modelName = models.find((model) => model.id === session.model)?.name ?? session.model
  const running = session.status === 'running'
  const waiting = session.status === 'waiting'
  const waitingOnQuestion = session.messages.some(
    (item) => item.kind === 'question' && item.question.status === 'pending',
  )
  return (
    <section className="run-summary" data-status={session.status}>
      <div className="run-summary-main">
        <span className="run-orb" data-status={session.status}>
          {running ? <Loader2 size={14} className="spin" /> : waiting ? <ShieldCheck size={14} /> : <CheckCircle2 size={14} />}
        </span>
        <div className="run-summary-text">
          <b>
            {waiting
              ? waitingOnQuestion
                ? '等待选择'
                : '等待批准'
              : session.status === 'idle'
                ? '会话空闲'
                : statusLabel(session.status)}
          </b>
          <span>
            {(session.lastEvent ?? '等待下一条消息').replace(/^等待批准(?: · )?/, '') || '等待审批命令'}
          </span>
        </div>
        <span className="run-summary-time mono">
          {running ? `${String(Math.floor(elapsed / 60)).padStart(2, '0')}:${String(elapsed % 60).padStart(2, '0')}` : relativeTime(session.updatedAt)}
        </span>
      </div>
      <div className="run-summary-stats">
        <div>
          <span>模型</span>
          <b className="mono">{modelName}</b>
        </div>
        <div>
          <span>Tokens</span>
          <b className="mono">{compactNumber(session.tokens.input + session.tokens.output)}</b>
        </div>
        <div>
          <span>变更</span>
          <b className="mono">{session.changes.length}</b>
        </div>
      </div>
    </section>
  )
}

function deriveActivity(session: Session): ActivityEvent[] {
  const events: ActivityEvent[] = []
  session.messages.forEach((item) => {
    if (item.kind === 'tool') {
      events.push({
        id: `${item.id}-tool`,
        ts: item.tool.startedAt,
        kind: item.tool.kind === 'subagent' ? 'subagent' : 'tool',
        label: `${item.tool.label}${item.tool.target ? ` · ${item.tool.target}` : ''}`,
        durationMs: item.tool.endedAt ? item.tool.endedAt - item.tool.startedAt : undefined,
        status:
          item.tool.status === 'running'
            ? 'running'
            : item.tool.status === 'error'
              ? 'error'
              : 'done',
      })
    } else if (item.kind === 'approval') {
      events.push({
        id: `${item.id}-approval`,
        ts: item.ts,
        kind: 'approval',
        label:
          item.approval.status === 'pending'
            ? `等待批准 · ${item.approval.command}`
            : item.approval.status === 'cancelled'
              ? `停止 · ${item.approval.command}`
              : `${item.approval.status === 'denied' ? '拒绝' : '批准'} · ${item.approval.command}`,
        status:
          item.approval.status === 'pending'
            ? 'waiting'
            : item.approval.status === 'cancelled'
              ? 'done'
              : item.approval.status === 'denied'
                ? 'error'
                : 'done',
      })
    } else if (item.kind === 'plan') {
      events.push({ id: `${item.id}-plan`, ts: item.ts, kind: 'plan', label: `生成计划 · ${item.plan.title}`, status: 'done' })
    } else if (item.kind === 'notice') {
      events.push({ id: `${item.id}-notice`, ts: item.ts, kind: 'system', label: item.text, status: 'done' })
    }
  })
  return events
}

/** Labels the data layer uses for non-tool run activity once it forwards it. */
const runtimeEventPattern = /模型|model|token|用量|重试|排队|retry|queue|思考|reason/i

/**
 * Model steps, thinking and token usage leave no tool item behind. Until the
 * activity store forwards the raw run activity, reconstruct them from the
 * session so the trace still explains what the model did between tools.
 */
function deriveModelActivity(session: Session): ActivityEvent[] {
  const events: ActivityEvent[] = []
  let step = 0
  for (const item of session.messages) {
    if (item.kind === 'assistant') {
      step += 1
      events.push({
        id: `${item.id}-model`,
        ts: item.ts,
        kind: 'run',
        label: `模型输出 · 第 ${step} 步`,
        detail: `${item.text.replace(/\s+/g, '').length} 字`,
        status: item.streaming ? 'running' : 'done',
      })
    } else if (item.kind === 'reasoning') {
      const live = item.durationSec == null && !item.stopped
      events.push({
        id: `${item.id}-reasoning`,
        ts: item.ts,
        kind: 'system',
        label: item.stopped ? '思考已停止' : live ? '思考中' : `思考 · ${item.durationSec} 秒`,
        detail: item.text.replace(/\s+/g, ' ').trim().slice(0, 48) || undefined,
        status: live ? 'running' : 'done',
      })
    }
  }
  const tokens = session.tokens.input + session.tokens.output
  if (tokens > 0) {
    events.push({
      id: `${session.id}-usage`,
      ts: session.updatedAt,
      kind: 'system',
      label: '本轮 token 用量',
      detail: `输入 ${formatTokens(session.tokens.input)} · 输出 ${formatTokens(session.tokens.output)}`,
      status: 'done',
    })
  }
  if (session.status === 'error') {
    events.push({
      id: `${session.id}-failed`,
      ts: session.updatedAt,
      kind: 'error',
      label: session.lastEvent?.trim() || '运行失败',
      status: 'error',
    })
  } else if (session.status === 'waiting') {
    const lastEvent = session.lastEvent?.trim()
    events.push({
      id: `${session.id}-waiting`,
      ts: session.updatedAt,
      kind: 'system',
      label: '等待响应',
      detail: lastEvent && lastEvent !== '等待响应' && lastEvent !== '等待批准' ? lastEvent : undefined,
      status: 'waiting',
    })
  }
  return events
}

type TraceStatus = ActivityEvent['status']

type TraceTokens = { input: number; output: number; total: number }

type TraceChild = {
  id: string
  kind: 'tool' | 'subagent' | 'approval' | 'plan' | 'system' | 'retry' | 'error'
  title: string
  target?: string
  detail?: string
  status: TraceStatus
  durationMs?: number
}

type TraceStep = {
  id: string
  step: number
  startedAt: number
  status: TraceStatus
  durationMs?: number
  model?: string
  route?: string
  contextChars?: number
  usd?: number
  tokens?: TraceTokens
  retries: number
  children: TraceChild[]
  note?: string
  error?: string
}

type TraceEntry = { kind: 'step'; step: TraceStep } | { kind: 'row'; row: TraceChild }

/** Tool names come from the kernel in English; the trace stays in Chinese. */
const toolTitles: Record<string, string> = {
  read: '读取',
  read_output: '读取输出',
  read_resource: '读取资源',
  read_skill: '读取技能',
  edit: '编辑',
  write: '写入',
  mkdir: '新建目录',
  list: '列目录',
  glob: '匹配文件',
  search: '搜索',
  grep: '搜索',
  stat: '查看信息',
  terminal: '终端',
  bash: '终端',
  start_job: '启动任务',
  get_job: '查询任务',
  wait_job: '等待任务',
  cancel_job: '取消任务',
  web_fetch: '抓取网页',
  get_plan: '读取计划',
  update_plan: '更新计划',
  ask_user: '询问用户',
  todo_write: '更新任务',
}

function isChinese(text: string) {
  return /[\u4e00-\u9fa5]/.test(text)
}

function recordOf(detail: string | undefined): Record<string, unknown> | undefined {
  if (!detail) return undefined
  const trimmed = detail.trim()
  if (!trimmed.startsWith('{')) return undefined
  try {
    const value: unknown = JSON.parse(trimmed)
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

function numberField(record: Record<string, unknown>, key: string) {
  const value = record[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function stringField(record: Record<string, unknown>, key: string) {
  const value = record[key]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function tokensOf(detail: string | undefined): TraceTokens | undefined {
  const record = recordOf(detail)
  if (!record) return undefined
  const input = numberField(record, 'inputTokens')
  const output = numberField(record, 'outputTokens')
  if (input === undefined || output === undefined) return undefined
  return { input, output, total: numberField(record, 'totalTokens') ?? input + output }
}

function toolRow(event: ActivityEvent): TraceChild {
  const [rawName, ...rest] = event.label.split(' · ')
  const name = rawName.trim()
  const target = rest.join(' · ').trim() || undefined
  const known = toolTitles[name]
  return {
    id: event.id,
    kind: event.kind === 'subagent' ? 'subagent' : 'tool',
    title: known ?? (isChinese(name) ? name : '调用工具'),
    target: known ? target : (target ?? name),
    detail: known ? undefined : isChinese(name) ? event.detail : undefined,
    status: event.status,
    durationMs: event.durationMs,
  }
}

function requestRow(event: ActivityEvent): TraceChild {
  const [head, ...rest] = event.label.split(' · ')
  return {
    id: event.id,
    kind: event.kind === 'plan' ? 'plan' : 'approval',
    title: head.trim(),
    target: rest.join(' · ').trim() || undefined,
    status: event.status,
    durationMs: event.durationMs,
  }
}

function retryRow(event: ActivityEvent): TraceChild {
  const detail = event.detail ?? ''
  const attempt = /Attempt (\d+)/i.exec(detail)?.[1]
  const wait = /in ([\d.]+) ms/i.exec(detail)?.[1]
  const causeRaw = /after (.+?)(?:;|$)/i.exec(detail)?.[1]
  const cause = causeRaw
    ? causeRaw.trim().replace('connection failure', '连接失败')
    : undefined
  const model = /model: ([^;]+)/i.exec(detail)?.[1]?.trim()
  const fallback = /fallback endpoint/i.test(detail)
  const parts = [
    attempt ? `第 ${attempt} 次` : undefined,
    wait
      ? `等待 ${Number(wait) >= 1000 ? `${(Number(wait) / 1000).toFixed(1)}s` : `${wait}ms`}`
      : undefined,
    cause,
    model ? `→ ${model}` : undefined,
  ].filter(Boolean)
  return {
    id: event.id,
    kind: 'retry',
    title: fallback ? '切换备用端点' : '重试模型请求',
    detail: parts.join(' · ') || undefined,
    status: 'waiting',
  }
}

function systemRow(event: ActivityEvent): TraceChild | undefined {
  const label = event.label.trim()
  if (/^Model tools$/i.test(label)) {
    return {
      id: event.id,
      kind: 'system',
      title: '模型能力',
      detail: '当前模型仅支持文本输出',
      status: 'done',
    }
  }
  if (/^Delegated usage$/i.test(label)) {
    const record = recordOf(event.detail)
    const tokens = record ? numberField(record, 'tokens') : undefined
    return {
      id: event.id,
      kind: 'system',
      title: '子代理用量',
      detail: tokens === undefined ? undefined : `${formatTokens(tokens)} tok`,
      status: 'done',
    }
  }
  if (/^cost budget$/i.test(label)) {
    return {
      id: event.id,
      kind: 'error',
      title: '费用预算',
      detail: event.detail,
      status: event.status,
    }
  }
  if (/compaction context size/i.test(label)) {
    const record = recordOf(event.detail)
    const after = record ? numberField(record, 'afterEstimatedTokens') : undefined
    return {
      id: event.id,
      kind: 'system',
      title: '压缩后上下文',
      detail: after === undefined ? undefined : `约 ${formatTokens(after)} tok`,
      status: 'done',
    }
  }
  if (isChinese(label)) {
    return {
      id: event.id,
      kind: event.status === 'error' ? 'error' : 'system',
      title: label,
      detail: event.detail && !event.detail.trim().startsWith('{') ? event.detail : undefined,
      status: event.status,
      durationMs: event.durationMs,
    }
  }
  return {
    id: event.id,
    kind: event.status === 'error' ? 'error' : 'system',
    title: '系统事件',
    detail: [label, event.detail].filter(Boolean).join(' · '),
    status: event.status,
    durationMs: event.durationMs,
  }
}

/**
 * Model steps are emitted as a start/finish pair plus usage, retry and cost
 * events. Group them by label instead of collapsing rows by time, and keep the
 * tool calls that follow each step as its children so the trace reads as a
 * timeline: 模型调度 → 工具执行 → 下一轮模型。
 */
function buildTrace(events: ActivityEvent[]): TraceEntry[] {
  const entries: TraceEntry[] = []
  const pending = new Map<string, TraceStep>()
  let current: TraceStep | undefined

  const createStep = (stepNo: number, ts: number, status: TraceStatus): TraceStep => {
    const step: TraceStep = {
      id: `step-${stepNo}-${entries.length}`,
      step: stepNo,
      startedAt: ts,
      status,
      retries: 0,
      children: [],
    }
    entries.push({ kind: 'step', step })
    current = step
    return step
  }

  const attach = (row: TraceChild) => {
    if (current) current.children.push(row)
    else entries.push({ kind: 'row', row })
  }

  for (const event of [...events].sort((a, b) => a.ts - b.ts)) {
    const label = event.label.trim()
    const stepMatch = /^Model step (\d+)$/i.exec(label)
    if (stepMatch) {
      const stepNo = Number(stepMatch[1])
      if (event.status === 'running') {
        if (stepNo === 1 && entries.some((entry) => entry.kind === 'step')) {
          entries.push({
            kind: 'row',
            row: { id: `run-${event.id}`, kind: 'system', title: '新一轮运行', status: 'done' },
          })
        }
        const step = createStep(stepNo, event.ts, 'running')
        pending.set(label, step)
      } else {
        const step = pending.get(label) ?? createStep(stepNo, event.ts, event.status)
        pending.delete(label)
        step.status = event.status
        current = step
        if (event.durationMs !== undefined) step.durationMs = event.durationMs
        if (event.status === 'error') {
          step.error = event.detail && !event.detail.trim().startsWith('{')
            ? '模型请求未完成'
            : '模型请求失败'
        }
      }
      continue
    }

    const outputMatch = /^模型输出 · 第 (\d+) 步$/.exec(label)
    if (outputMatch) {
      const step = createStep(Number(outputMatch[1]), event.ts, event.status)
      step.note = event.detail
      continue
    }

    if (/compaction token usage/i.test(label)) {
      const tokens = tokensOf(event.detail)
      if (tokens) {
        attach({
          id: event.id,
          kind: 'system',
          title: '压缩用量',
          detail: `输入 ${formatTokens(tokens.input)} · 输出 ${formatTokens(tokens.output)}`,
          status: 'done',
        })
      }
      continue
    }

    if (/token usage/i.test(label)) {
      const tokens = tokensOf(event.detail)
      const model = recordOf(event.detail) ? stringField(recordOf(event.detail)!, 'model') : undefined
      if (current) {
        if (tokens) current.tokens = tokens
        if (model) current.model = model
      } else if (tokens) {
        entries.push({
          kind: 'row',
          row: {
            id: event.id,
            kind: 'system',
            title: '模型 token 用量',
            detail: `输入 ${formatTokens(tokens.input)} · 输出 ${formatTokens(tokens.output)}`,
            status: 'done',
          },
        })
      }
      continue
    }

    if (/retry/i.test(label)) {
      attach(retryRow(event))
      continue
    }

    if (/model cost \(usd\)/i.test(label)) {
      const record = recordOf(event.detail)
      if (current && record) {
        const usd = numberField(record, 'usd')
        if (usd !== undefined) current.usd = usd
        const route = stringField(record, 'route')
        if (route) current.route = route
        const model = stringField(record, 'model')
        if (model) current.model = model
      }
      continue
    }

    if (/snapshot/i.test(label)) {
      const record = recordOf(event.detail)
      const totalChars = record ? numberField(record, 'totalChars') : undefined
      if (current && totalChars !== undefined) {
        current.contextChars = totalChars
      } else {
        entries.push({
          kind: 'row',
          row: {
            id: event.id,
            kind: 'system',
            title: '上下文快照',
            detail: totalChars === undefined ? undefined : `约 ${formatTokens(totalChars)} 字符`,
            status: 'done',
          },
        })
      }
      continue
    }

    if (event.kind === 'tool' || event.kind === 'subagent') {
      attach(toolRow(event))
      continue
    }

    if (event.kind === 'approval' || event.kind === 'plan') {
      attach(requestRow(event))
      continue
    }

    if (event.kind === 'error') {
      entries.push({
        kind: 'row',
        row: {
          id: event.id,
          kind: 'error',
          title: event.label.trim() || '运行失败',
          detail: event.detail,
          status: 'error',
        },
      })
      continue
    }

    const row = systemRow(event)
    if (!row) continue
    attach(row)
  }

  return entries
}

function matchesFilter(row: TraceChild, filter: 'all' | 'tool' | 'approval') {
  if (filter === 'all') return true
  if (filter === 'tool') return row.kind === 'tool' || row.kind === 'subagent'
  return row.kind === 'approval'
}

function filterTrace(entries: TraceEntry[], filter: 'all' | 'tool' | 'approval'): TraceEntry[] {
  if (filter === 'all') return entries
  return entries
    .map((entry): TraceEntry | null => {
      if (entry.kind === 'row') return matchesFilter(entry.row, filter) ? entry : null
      const children = entry.step.children.filter((row) => matchesFilter(row, filter))
      return children.length > 0 ? { kind: 'step', step: { ...entry.step, children } } : null
    })
    .filter((entry): entry is TraceEntry => entry !== null)
}

function traceIcon(kind: TraceChild['kind']) {
  if (kind === 'tool') return <Wrench size={10} />
  if (kind === 'subagent') return <Bot size={10} />
  if (kind === 'approval') return <ShieldCheck size={10} />
  if (kind === 'plan') return <Layers size={10} />
  if (kind === 'retry') return <RotateCcw size={10} />
  if (kind === 'error') return <AlertTriangle size={10} />
  return <CircleDashed size={10} />
}

function TraceChildRow({ row }: { row: TraceChild }) {
  return (
    <div className="trace-row" data-kind={row.kind} data-status={row.status}>
      <span className="trace-row-icon">{traceIcon(row.kind)}</span>
      <div className="trace-row-main">
        <div className="trace-row-title">
          <span className="trace-verb">{row.title}</span>
          {row.target && <span className="trace-target mono">{row.target}</span>}
          {row.status === 'error' && row.kind !== 'error' && (
            <span className="trace-chip danger">失败</span>
          )}
          {row.status === 'waiting' && row.kind === 'approval' && (
            <span className="trace-chip warn">等待</span>
          )}
        </div>
        {row.detail && <div className="trace-row-detail">{row.detail}</div>}
      </div>
      <span className="trace-row-side mono">
        {row.durationMs !== undefined ? formatDurationMs(row.durationMs) : ''}
      </span>
    </div>
  )
}

function TraceStepRow({
  step,
  modelName,
  provider,
}: {
  step: TraceStep
  modelName: string
  provider?: string
}) {
  return (
    <div className="trace-step" data-status={step.status}>
      <div className="trace-step-head">
        <span className="trace-step-no mono">#{step.step}</span>
        <div className="trace-step-main">
          <div className="trace-step-title">
            <span className="trace-title">模型调用</span>
            <span className="trace-model mono">{modelName}</span>
            {provider && <span className="trace-chip mono">{provider}</span>}
            {step.route && <span className="trace-chip mono">路由 {step.route}</span>}
            {step.retries > 0 && <span className="trace-chip warn">重试 {step.retries}</span>}
            {step.status === 'error' && <span className="trace-chip danger">失败</span>}
            {step.status === 'running' && <span className="trace-chip info">运行中</span>}
          </div>
          <div className="trace-step-meta">
            {step.durationMs !== undefined && (
              <span className="mono">耗时 {formatDurationMs(step.durationMs)}</span>
            )}
            {step.tokens && (
              <>
                <span className="mono">输入 {compactNumber(step.tokens.input)}</span>
                <span className="mono">输出 {compactNumber(step.tokens.output)}</span>
              </>
            )}
            {step.contextChars !== undefined && (
              <span className="mono">上下文 {compactNumber(step.contextChars)} 字符</span>
            )}
            {step.usd !== undefined && <span className="mono">费用 {money(step.usd)}</span>}
            {step.note && <span>{step.note}</span>}
          </div>
          {step.error && <div className="trace-error">{step.error}</div>}
          {step.children.length > 0 && (
            <div className="trace-children">
              {step.children.map((row) => (
                <TraceChildRow key={row.id} row={row} />
              ))}
            </div>
          )}
        </div>
        <span className="trace-step-time mono">{clockTime(step.startedAt)}</span>
      </div>
    </div>
  )
}

/** 轨迹状态的中文标签。 */
function traceStatusLabel(status: HarnessTraceSpan['status']): string {
  if (status === 'ok') return '成功'
  if (status === 'error') return '错误'
  if (status === 'cancelled') return '已取消'
  return '进行中'
}

/**
 * 服务端执行轨迹：turn → step → model/tool，选中一行看服务端记录的事实。
 * 进行中的 span 只显示开始时刻，不拿当前时间伪造耗时。
 *
 * 旧构成模式的 `phase`/`node` 与合成标记 `synthetic`/`implicit` 不由前端读取
 * 或展示；缺 `step/start` 的旧日志由服务端显式报错，这里只渲染错误态，不做
 * 前端合成或兜底。
 * @param props - 当前会话。
 */
function TraceTab({ session }: { session: Session }) {
  const [payload, setPayload] = useState<HarnessTracePayload | undefined>()
  const [error, setError] = useState<string | undefined>()
  const [selectedId, setSelectedId] = useState<string | undefined>()
  const [nonce, setNonce] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    setError(undefined)
    setPayload(undefined)
    setSelectedId(undefined)
    readHarnessTrace(session.id, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return
        setPayload(next)
        setSelectedId(defaultSelection(next.trace)?.id)
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return
        setError(cause instanceof Error ? cause.message : String(cause))
      })
    return () => controller.abort()
  }, [session.id, nonce])

  const state = traceViewState(payload, error)
  const rows = useMemo(() => (payload === undefined ? [] : flattenTrace(payload.trace)), [payload])
  const selected = useMemo(
    () => (payload === undefined ? undefined : findSpan(payload.trace, selectedId)),
    [payload, selectedId],
  )
  const steps = useMemo(
    () => (payload === undefined ? 0 : payload.trace.reduce((total, turn) => total + turn.steps.length, 0)),
    [payload],
  )

  return (
    <div className="inspector-scroll">
      <div className="inspector-section-head" style={{ marginTop: 0 }}>
        <span className="eyebrow">执行轨迹</span>
        <span className="mono" style={{ fontSize: 9, color: 'var(--text-3)' }}>
          {payload === undefined ? '—' : `${payload.trace.length} 轮 · ${steps} 步`}
        </span>
      </div>
      {state === 'loading' && (
        <div className="inspector-empty">
          <Loader2 size={12} className="spin" /> 读取轨迹…
        </div>
      )}
      {state === 'error' && (
        <>
          <div className="trace-error" role="alert">
            {error}
          </div>
          <button
            type="button"
            className="icon-btn sm"
            style={{ marginTop: 8 }}
            onClick={() => setNonce((value) => value + 1)}
            aria-label="重新读取轨迹"
          >
            <RotateCcw size={12} /> 重试
          </button>
        </>
      )}
      {state === 'empty' && (
        <div className="inspector-empty">这个会话还没有可显示的轨迹。</div>
      )}
      {state === 'ready' && (
        <div className="trace-list" role="tree" aria-label="执行轨迹">
          {rows.map((row) => {
            const timing = timingOf(row.span)
            const errorText = typeof row.span.attributes.error === 'string' ? row.span.attributes.error : undefined
            return (
              <div key={row.span.id}>
                <button
                  type="button"
                  className="trace-row"
                  role="treeitem"
                  aria-selected={selectedId === row.span.id}
                  data-status={row.span.status}
                  onClick={() => setSelectedId(row.span.id)}
                  style={{
                    width: '100%',
                    textAlign: 'left',
                    paddingLeft: 4 + row.depth * 14,
                    ...(selectedId === row.span.id ? { background: 'var(--bg-hover)' } : {}),
                  }}
                >
                  <ChevronRight size={10} style={{ opacity: row.depth === 0 ? 1 : 0.45 }} />
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {row.label}
                  </span>
                  <span
                    className={`trace-chip${row.span.status === 'error' ? ' danger' : row.span.status === 'running' ? ' info' : ''}`}
                  >
                    {traceStatusLabel(row.span.status)}
                  </span>
                  <span className="trace-step-time">{timing.label}</span>
                </button>
                {errorText !== undefined && (
                  <div className="trace-error" style={{ marginLeft: 4 + row.depth * 14 }}>
                    {errorText}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
      {selected !== undefined && (
        <>
          <div className="inspector-section-head">
            <span className="eyebrow">选中详情</span>
            <span className="mono" style={{ fontSize: 9, color: 'var(--text-3)' }}>{selected.kind}</span>
          </div>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: '76px minmax(0, 1fr)',
              gap: '3px 8px',
              fontSize: 10.5,
              lineHeight: 1.5,
            }}
          >
            {detailOf(selected).map((detail) => (
              <Fragment key={detail.label}>
                <span style={{ color: 'var(--text-3)' }}>{detail.label}</span>
                <span className="mono" style={{ overflowWrap: 'anywhere' }}>{detail.value}</span>
              </Fragment>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

function ActivityTab({ session }: { session: Session }) {
  const activities = useUIStore((state) => state.activityBySession[session.id])
  const models = useUIStore((state) => state.models)
  const [filter, setFilter] = useState<'all' | 'tool' | 'approval'>('all')
  const base = activities && activities.length > 0 ? activities : deriveActivity(session)
  const trace = useMemo(() => {
    // The activity store wins when it already carries model/token events;
    // do not duplicate reconstructed rows underneath it.
    const supplied = base.some((event) => runtimeEventPattern.test(event.label))
    const hasWaiting = base.some((event) => event.status === 'waiting')
    const hasError = base.some((event) => event.status === 'error')
    const extra = (supplied ? [] : deriveModelActivity(session)).filter((event) => {
      if (event.status === 'waiting') return !hasWaiting
      if (event.kind === 'error') return !hasError
      return true
    })
    return buildTrace([...base, ...extra])
  }, [base, session])
  const entries = useMemo(() => filterTrace(trace, filter), [trace, filter])
  const modelName = (id?: string) => {
    const key = id ?? session.model
    return models.find((model) => model.id === key)?.name ?? key ?? '模型'
  }
  const providerOf = (id?: string) => {
    const provider = models.find((model) => model.id === (id ?? session.model))?.provider
    return provider || undefined
  }

  return (
    <div className="inspector-scroll">
      <RunSummary session={session} />
      <div className="inspector-section-head">
        <span className="eyebrow">运行轨迹</span>
        <div className="mini-tabs">
          {(['all', 'tool', 'approval'] as const).map((id) => (
            <button type="button" key={id} data-active={filter === id} onClick={() => setFilter(id)}>
              {id === 'all' ? '全部' : id === 'tool' ? '工具' : '审批'}
            </button>
          ))}
        </div>
      </div>
      <div className="trace-list">
        {entries.map((entry) =>
          entry.kind === 'step' ? (
            <TraceStepRow
              key={entry.step.id}
              step={entry.step}
              modelName={modelName(entry.step.model)}
              provider={providerOf(entry.step.model)}
            />
          ) : (
            <TraceChildRow key={entry.row.id} row={entry.row} />
          ),
        )}
        {entries.length === 0 && <div className="inspector-empty">还没有运行事件。</div>}
      </div>
    </div>
  )
}

function FilesTab({ session }: { session: Session }) {
  const openFile = useUIStore((state) => state.openFile)
  const setView = useUIStore((state) => state.setView)
  const files = useUIStore((state) => state.files)
  const filesLoaded = useUIStore((state) => state.filesLoaded)
  const filesError = useUIStore((state) => state.filesError)
  const openFiles = useUIStore((state) => state.openFiles)
  const fileProjectId = useUIStore((state) => state.fileProjectId)
  const activeProjectId = useUIStore((state) => state.activeProjectId)
  // 最近读取只来自真实打开过的文件：openFiles 按打开顺序追加，这里倒序取最近
  // 四个；切换工作区后旧列表不属于当前工作区，直接不显示。
  const recent = fileProjectId === activeProjectId ? [...openFiles].reverse().slice(0, 4) : []
  const root = files[0]
  // 根目录展示跳过隐藏条目（.git/.codex 等），它们仍在 store 的真实树里。
  const rootEntries = (root?.children ?? []).filter((node) => !node.name.startsWith('.'))

  return (
    <div className="inspector-scroll">
      <div className="inspector-section-head">
        <span className="eyebrow">本会话触达</span>
        <span className="mono" style={{ fontSize: 9, color: 'var(--text-3)' }}>
          {session.changes.length} 变更
        </span>
      </div>
      {session.changes.length > 0 ? (
        <div className="file-change-list">
          {session.changes.map((change) => (
            <button type="button" className="file-row" key={change.path} onClick={() => openFile(change.path)}>
              <span className="file-row-icon" data-status={change.status}>
                {change.status === 'A' ? <FilePlus2 size={12} /> : change.status === 'D' ? <FileMinus2 size={12} /> : <FilePenLine size={12} />}
              </span>
              <span className="file-row-main">
                <span className="file-row-name">{basename(change.path)}</span>
                <span className="file-row-path mono">{change.path}</span>
              </span>
              <span className="file-row-stat mono">
                <i>+{change.additions}</i>
                <em>−{change.deletions}</em>
              </span>
            </button>
          ))}
        </div>
      ) : (
        <div className="inspector-empty">本会话还没有修改文件。</div>
      )}

      <div className="inspector-section-head" style={{ marginTop: 18 }}>
        <span className="eyebrow">最近读取</span>
        <button type="button" className="inspector-link" onClick={() => setView('files')}>
          浏览全部 <ArrowUpRight size={10} />
        </button>
      </div>
      {recent.length > 0 ? (
        <div className="recent-files">
          {recent.map((path) => (
            <button type="button" className="recent-file" key={path} onClick={() => openFile(path)}>
              <FileText size={12} />
              <span>{path}</span>
              <ChevronRight size={11} />
            </button>
          ))}
        </div>
      ) : (
        <div className="inspector-empty">还没有打开过文件。</div>
      )}

      <div className="inspector-section-head" style={{ marginTop: 18 }}>
        <span className="eyebrow">工作区根目录</span>
      </div>

      {filesError !== undefined ? (
        <div className="inspector-empty">无法读取工作区文件：{filesError}</div>
      ) : !filesLoaded ? (
        <div className="inspector-empty">正在读取工作区…</div>
      ) : rootEntries.length > 0 ? (
        <div className="workspace-mini">
          {rootEntries.slice(0, 5).map((node) => (
            <button
              type="button"
              className="workspace-mini-row"
              key={node.id}
              onClick={() => {
                if (node.type === 'file') openFile(node.path)
                else setView('files')
              }}
            >
              <span className="mono">{node.type === 'dir' ? '▸' : '·'}</span>
              {node.name}
            </button>
          ))}
        </div>
      ) : (
        <div className="inspector-empty">工作区没有可显示的文件。</div>
      )}
    </div>
  )
}

function ChangesTab({ session }: { session: Session }) {
  const openFile = useUIStore((state) => state.openFile)
  const stats = totalDiff(session.changes)
  const max = Math.max(1, ...session.changes.map((change) => change.additions + change.deletions))

  return (
    <div className="inspector-scroll">
      <div className="changes-hero">
        <div>
          <span className="eyebrow">未提交变更</span>
          <div className="changes-total mono">
            +{stats.additions} <em>−{stats.deletions}</em>
          </div>
        </div>
        <div className="change-ring">
          <svg viewBox="0 0 36 36" aria-hidden="true">
            <circle cx="18" cy="18" r="15" fill="none" stroke="var(--bg-active)" strokeWidth="3" />
            <circle
              cx="18"
              cy="18"
              r="15"
              fill="none"
              stroke="var(--accent)"
              strokeWidth="3"
              strokeLinecap="round"
              strokeDasharray={`${Math.min(94, 18 + session.changes.length * 14)} 94`}
              transform="rotate(-90 18 18)"
            />
          </svg>
          <b>{session.changes.length}</b>
        </div>
      </div>

      <div className="inspector-section-head">
        <span className="eyebrow">文件</span>
      </div>

      {session.changes.length === 0 && <div className="inspector-empty">没有未提交变更。</div>}
      <div className="change-bars">
        {session.changes.map((change) => (
          <button type="button" className="change-bar" key={change.path} onClick={() => openFile(change.path)}>
            <span className="change-bar-top">
              <span className="file-row-icon" data-status={change.status}>
                {change.status === 'A' ? <FilePlus2 size={11} /> : <FilePenLine size={11} />}
              </span>
              <span className="change-bar-name">{basename(change.path)}</span>
              <span className="change-bar-dir mono">{change.path.split('/').slice(0, -1).join('/')}</span>
              <span className="change-bar-stat mono">+{change.additions} −{change.deletions}</span>
            </span>
            <span className="change-bar-track">
              <i
                className="add"
                style={{ width: `${(change.additions / max) * 100}%` }}
              />
              <i
                className="del"
                style={{ width: `${(change.deletions / max) * 100}%` }}
              />
            </span>
          </button>
        ))}
      </div>
    </div>
  )
}

/**
 * 子代理面板：列出当前活跃的子 agent，并可停止某个子 agent。
 *
 * 子 agent 在运行中才出现；打开面板后每 3 秒刷新一次，离开即停。
 */
function SubagentsTab() {
  const pushToast = useUIStore((state) => state.pushToast)
  const [subagents, setSubagents] = useState<readonly SubagentSummary[]>([])
  const [selectedChild, setSelectedChild] = useState<string | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [nonce, setNonce] = useState(0)

  useEffect(() => {
    let closed = false
    const load = async (): Promise<void> => {
      try {
        const list = await listSubagents()
        if (closed) return
        setSubagents(list)
        setError(undefined)
      } catch (err) {
        if (!closed) setError(err instanceof Error ? err.message : String(err))
      } finally {
        if (!closed) setLoading(false)
      }
    }
    setLoading(true)
    void load()
    const timer = setInterval(() => {
      void load()
    }, 3000)
    return () => {
      closed = true
      clearInterval(timer)
    }
  }, [nonce])

  return (
    <div className="inspector-scroll">
      <div className="inspector-section-head" style={{ marginTop: 0 }}>
        <span className="eyebrow">ACTIVE SUBAGENTS</span>
        <span className="chip mono">{subagents.length}</span>
      </div>
      {error !== undefined && (
        <>
          <div className="mcp-error" role="alert">
            <AlertTriangle size={11} />
            <span>子代理读取失败：{error}</span>
          </div>
          <button
            type="button"
            className="icon-btn sm"
            style={{ marginTop: 8 }}
            onClick={() => {
              setLoading(true)
              setNonce((value) => value + 1)
            }}
            aria-label="重新读取子代理"
          >
            <RotateCcw size={12} /> 重试
          </button>
        </>
      )}
      {loading && error === undefined && subagents.length === 0 && (
        <div className="inspector-empty">正在读取子代理…</div>
      )}
      {!loading && error === undefined && subagents.length === 0 && (
        <div className="inspector-empty">当前没有活跃子代理。子代理在运行中出现。</div>
      )}
      {subagents.length > 0 && (
        <AgentTree
          agents={subagents}
          selectedId={selectedChild}
          onSelect={setSelectedChild}
        />
      )}
      {selectedChild !== undefined && (() => {
        const selected = subagents.find((subagent) => subagent.childId === selectedChild)
        if (selected === undefined) return null
        return (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10 }}>
            <span className="mono" style={{ fontSize: 11.5, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
              已选：{selected.name}
            </span>
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                void stopSubagent(selected.childId).then(
                  () => pushToast('已请求停止子代理', 'info'),
                  (err: unknown) => setError(err instanceof Error ? err.message : String(err)),
                )
              }}
            >
              停止
            </button>
          </div>
        )
      })()}
    </div>
  )
}

function ContextTab({ session }: { session: Session }) {
  const setSettingsOpen = useUIStore((state) => state.setSettingsOpen)
  const segments = useMemo(() => contextSegmentsFor(session), [session])
  const percent = session.contextWindow === undefined
    ? 0
    : Math.min(100, Math.round((session.contextUsed / session.contextWindow) * 100))
  const remaining = session.contextWindow === undefined
    ? undefined
    : session.contextWindow - session.contextUsed

  return (
    <div className="inspector-scroll">
      <div className="context-hero">
        <div className="context-ring" style={{ background: `conic-gradient(var(--accent) ${percent}%, var(--bg-active) 0)` }}>
          <div className="context-ring-inner">
            <b>{session.contextWindow === undefined ? '未知' : `${percent}%`}</b>
            <span>{session.contextWindow === undefined ? '上下文窗口' : '已用'}</span>
          </div>
        </div>
        <div className="context-numbers">
          <div className="context-big mono">{formatTokens(session.contextUsed)}</div>
          <div className="context-sub mono">
            {session.contextWindow === undefined ? '/ 未知 tokens' : `/ ${formatTokens(session.contextWindow)} tokens`}
          </div>
          <div className="context-remain">
            {remaining === undefined ? '宿主未报告上下文窗口' : `剩余 ${formatTokens(remaining)}`}
          </div>
          <div className="context-round mono">
            本轮输入 / 输出 {compactNumber(session.tokens.input + session.tokens.output)} tok
          </div>
        </div>
      </div>

      <div className="context-segments">
        {segments.map((segment) => (
          <div className="context-segment" key={segment.id}>
            <span className="segment-dot" style={{ background: segment.color }} />
            <div className="segment-main">
              <div className="segment-top">
                <b>{segment.label}</b>
                <span className="mono">{formatTokens(segment.tokens)}</span>
              </div>
              <div className="segment-bar">
                <i style={{ width: `${Math.min(100, (segment.tokens / session.contextUsed) * 100)}%`, background: segment.color }} />
              </div>
              <span className="segment-desc">{segment.description}</span>
            </div>
          </div>
        ))}
      </div>

      <div className="memory-block">
        <div className="memory-head">
          <span>
            <Brain size={12} /> 项目记忆
          </span>
          <span className="mono">未接入</span>
        </div>
        {/* 宿主目前没有项目记忆接口：不展示条目，也不伪造数量或开关。 */}
        <div className="inspector-empty">
          宿主没有提供记忆条目接口，这里不展示任何条目；记忆设置仍可打开。
        </div>
      </div>

      <div className="context-actions">
        <button type="button" className="btn btn-sm" onClick={() => setSettingsOpen(true, 'general')}>
          <Brain size={12} /> 记忆设置
        </button>
      </div>

      <div className="context-note">
        <Layers size={11} />
        <span>编辑 <b>AGENTS.md</b> 或调整上下文规则，会改变下一轮请求的组成。</span>
      </div>
      <button type="button" className="inspector-link" onClick={() => setSettingsOpen(true, 'general')}>
        管理上下文规则 <ChevronRight size={10} />
      </button>
    </div>
  )
}
