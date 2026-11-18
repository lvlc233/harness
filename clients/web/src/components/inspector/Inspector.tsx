import { useEffect, useMemo, useState } from 'react'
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
  ShieldCheck,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react'
import { contextSegmentsFor, useUIStore } from '../../lib/store'
import {
  basename,
  clockTime,
  compactNumber,
  formatDurationMs,
  formatTokens,
  relativeTime,
  statusLabel,
  totalDiff,
} from '../../lib/format'
import type { ActivityEvent, Session } from '../../types'

const tabDefs = [
  { id: 'activity' as const, label: '轨迹', icon: Activity },
  { id: 'files' as const, label: '文件', icon: Files },
  { id: 'changes' as const, label: '变更', icon: GitCompareArrows },
  { id: 'context' as const, label: '上下文', icon: Gauge },
]

export function Inspector() {
  const tab = useUIStore((state) => state.inspectorTab)
  const setTab = useUIStore((state) => state.setInspectorTab)
  const setOpen = useUIStore((state) => state.setInspectorOpen)
  const sessions = useUIStore((state) => state.sessions)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const session = sessions.find((entry) => entry.id === activeSessionId)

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
          {tabDefs.map((def) => {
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
        {tab === 'files' && <FilesTab session={session} />}
        {tab === 'changes' && <ChangesTab session={session} />}
        {tab === 'context' && <ContextTab session={session} />}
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
            : `${item.approval.status === 'denied' ? '拒绝' : '批准'} · ${item.approval.command}`,
        status:
          item.approval.status === 'pending'
            ? 'waiting'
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

function activityIcon(event: ActivityEvent) {
  if (event.kind === 'tool') return <Wrench size={9} />
  if (event.kind === 'subagent') return <Bot size={9} />
  if (event.kind === 'approval') return <ShieldCheck size={9} />
  if (event.kind === 'plan') return <Layers size={9} />
  if (event.kind === 'error') return <AlertTriangle size={9} />
  if (event.kind === 'run') return <Activity size={9} />
  if (event.label.startsWith('思考')) return <Sparkles size={9} />
  if (/token|用量/i.test(event.label)) return <Gauge size={9} />
  return <CircleDashed size={9} />
}

/**
 * Runs' model activity carries JSON payloads (usage counters, request
 * snapshots). Keep the readable part on the trace line instead of dumping it.
 */
function activityDetail(detail: string | undefined): string | undefined {
  if (!detail) return undefined
  const trimmed = detail.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return trimmed.length > 72 ? `${trimmed.slice(0, 71)}…` : trimmed
  }
  try {
    const value: unknown = JSON.parse(trimmed)
    const record = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
    if (!record) return undefined
    const input = typeof record.inputTokens === 'number' ? record.inputTokens : undefined
    const output = typeof record.outputTokens === 'number' ? record.outputTokens : undefined
    if (input !== undefined && output !== undefined) {
      return `${formatTokens(input)} → ${formatTokens(output)} tok`
    }
    if (typeof record.command === 'string') {
      return record.command.length > 64 ? `${record.command.slice(0, 63)}…` : record.command
    }
    if (typeof record.message === 'string') {
      return record.message.length > 72 ? `${record.message.slice(0, 71)}…` : record.message
    }
    if (typeof record.totalChars === 'number') return `上下文 ${formatTokens(record.totalChars)} 字符`
    if (typeof record.step === 'number') return `第 ${record.step} 步`
    return undefined
  } catch {
    return trimmed.length > 72 ? `${trimmed.slice(0, 71)}…` : trimmed
  }
}

/** Collapses a start/response pair sharing one label into a single row. */
function mergeActivityRows(events: ActivityEvent[]): ActivityEvent[] {
  const merged: ActivityEvent[] = []
  for (const event of events) {
    const previous = merged[merged.length - 1]
    const mergeable = event.kind === 'run' || event.kind === 'system'
    if (
      mergeable &&
      previous &&
      previous.kind === event.kind &&
      previous.label === event.label &&
      Math.abs(event.ts - previous.ts) < 2000
    ) {
      merged[merged.length - 1] = {
        ...event,
        ts: previous.ts,
        detail: event.detail ?? previous.detail,
        durationMs: event.durationMs ?? previous.durationMs,
        status: event.status === 'done' ? event.status : previous.status,
      }
      continue
    }
    merged.push(event)
  }
  return merged
}

function ActivityTab({ session }: { session: Session }) {
  const activities = useUIStore((state) => state.activityBySession[session.id])
  const [filter, setFilter] = useState<'all' | 'tool' | 'approval'>('all')
  const base = activities && activities.length > 0 ? activities : deriveActivity(session)
  const events = useMemo(() => {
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
    return mergeActivityRows([...base, ...extra].sort((a, b) => a.ts - b.ts))
  }, [base, session])
  const filtered = events.filter((event) => {
    if (filter === 'all') return true
    if (filter === 'tool') return event.kind === 'tool' || event.kind === 'subagent'
    return event.kind === 'approval'
  })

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
      <div className="activity-list">
        {filtered.map((event, index) => {
          const detail = activityDetail(event.detail)
          return (
            <div className="activity-row" key={event.id} data-status={event.status}>
              <div className="activity-rail">
                <span className="activity-node">{activityIcon(event)}</span>
                {index < filtered.length - 1 && <span className="activity-line" />}
              </div>
              <div className="activity-main">
                <div className="activity-label">{event.label}</div>
                <div className="activity-meta">
                  <span className="mono">{clockTime(event.ts)}</span>
                  {detail && <span>{detail}</span>}
                </div>
              </div>
              <span className="activity-duration mono">
                {event.durationMs ? formatDurationMs(event.durationMs) : ''}
              </span>
            </div>
          )
        })}
        {filtered.length === 0 && <div className="inspector-empty">还没有运行事件。</div>}
      </div>
    </div>
  )
}

function FilesTab({ session }: { session: Session }) {
  const openFile = useUIStore((state) => state.openFile)
  const setView = useUIStore((state) => state.setView)
  const files = useUIStore((state) => state.files)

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
      <div className="recent-files">
        {['AGENTS.md', 'docs/architecture.md', 'src/components/Composer.tsx', 'tests/stream.test.ts'].map((path) => (
          <button type="button" className="recent-file" key={path} onClick={() => openFile(path)}>
            <FileText size={12} />
            <span>{path}</span>
            <ChevronRight size={11} />
          </button>
        ))}
      </div>

      <div className="inspector-section-head" style={{ marginTop: 18 }}>
        <span className="eyebrow">工作区根目录</span>
      </div>

      <div className="workspace-mini">
        {files[0]?.children?.slice(0, 5).map((node) => (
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
    </div>
  )
}

function ChangesTab({ session }: { session: Session }) {
  const openFile = useUIStore((state) => state.openFile)
  const revert = useUIStore((state) => state.revertChanges)
  const checkpoint = useUIStore((state) => state.createCheckpoint)
  const commit = useUIStore((state) => state.commitChanges)
  const stats = totalDiff(session.changes)
  const max = Math.max(1, ...session.changes.map((change) => change.additions + change.deletions))
  const confirmRevert = () => {
    if (
      session.changes.length > 0 &&
      window.confirm(`还原全部 ${session.changes.length} 个文件？这会丢弃当前工作区里的这些改动。`)
    ) {
      revert()
    }
  }
  const confirmCommit = () => {
    if (
      session.changes.length > 0 &&
      window.confirm(`提交 ${session.changes.length} 个文件到当前工作区？`)
    ) {
      commit()
    }
  }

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

      {session.checkpoint && (
        <div className="checkpoint-row">
          <Camera size={12} />
          <div>
            <b>{session.checkpoint}</b>
            <span>可以还原到此检查点</span>
          </div>
          <button type="button" className="icon-btn sm" onClick={confirmRevert} title="还原所有变更">
            <RotateCcw size={12} />
          </button>
        </div>
      )}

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

      <div className="changes-actions">
        <button type="button" className="btn btn-sm" onClick={checkpoint}>
          <Camera size={12} /> 创建检查点
        </button>
        <button
          type="button"
          className="btn btn-sm btn-danger"
          onClick={confirmRevert}
          disabled={session.changes.length === 0}
        >
          <RotateCcw size={12} /> 还原全部
        </button>
      </div>
      {session.changes.length > 0 && (
        <button type="button" className="btn btn-sm btn-primary changes-commit" onClick={confirmCommit}>
          <CheckCircle2 size={12} /> 提交 {session.changes.length} 个文件
        </button>
      )}
    </div>
  )
}

const memoryEntries = [
  { id: 'mem-1', text: '提交前必须运行 npm run check', source: 'AGENTS.md' },
  { id: 'mem-2', text: '更新计划时保留旧计划卡片，不改写历史', source: '会话记忆' },
  { id: 'mem-3', text: '界面文案使用中文，技术名词保留英文', source: '用户偏好' },
]

function ContextTab({ session }: { session: Session }) {
  const compact = useUIStore((state) => state.compactContext)
  const setSettingsOpen = useUIStore((state) => state.setSettingsOpen)
  const [activeMemory, setActiveMemory] = useState<Set<string>>(
    new Set(memoryEntries.map((entry) => entry.id)),
  )
  const segments = useMemo(() => contextSegmentsFor(session), [session])
  const percent = Math.min(100, Math.round((session.contextUsed / session.contextWindow) * 100))
  const remaining = session.contextWindow - session.contextUsed

  const toggleMemory = (id: string) => {
    setActiveMemory((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <div className="inspector-scroll">
      <div className="context-hero">
        <div className="context-ring" style={{ background: `conic-gradient(var(--accent) ${percent}%, var(--bg-active) 0)` }}>
          <div className="context-ring-inner">
            <b>{percent}%</b>
            <span>已用</span>
          </div>
        </div>
        <div className="context-numbers">
          <div className="context-big mono">{formatTokens(session.contextUsed)}</div>
          <div className="context-sub mono">/ {formatTokens(session.contextWindow)} tokens</div>
          <div className="context-remain">剩余 {formatTokens(remaining)}</div>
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
          <span className="mono">{activeMemory.size} 条注入</span>
        </div>
        {memoryEntries.map((entry) => {
          const on = activeMemory.has(entry.id)
          return (
            <button
              type="button"
              key={entry.id}
              className="memory-row"
              data-on={on}
              onClick={() => toggleMemory(entry.id)}
            >
              <span className="memory-check">{on ? <CheckCircle2 size={11} /> : <CircleDashed size={11} />}</span>
              <span className="memory-text">{entry.text}</span>
              <span className="memory-source mono">{entry.source}</span>
            </button>
          )
        })}
      </div>

      <div className="context-actions">
        <button type="button" className="btn btn-sm" onClick={compact}>
          <Minimize2 size={12} /> 压缩上下文
        </button>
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
