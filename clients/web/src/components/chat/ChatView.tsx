import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ArrowUp, Square } from 'lucide-react'
import type { HarnessRun } from '../../../../../src/domain/harness'
import type { RequestCard } from '../../../../../src/domain/protocol'
import { useUIStore } from '../../lib/store'
import {
  bindHarnessWorkspace,
  listHarnessWorkspaces,
  previewHarnessResume,
  readHarnessRun,
  readHarnessServiceStatus,
  resumeHarnessRun,
  startHarnessRun,
  stopHarnessRun,
} from '../../lib/harness-runtime'
import { HarnessRequest } from './HarnessRequest'
import { HarnessRunModal } from './HarnessRunModal'
import { Markdown } from './Markdown'
import '../../styles/harness-live.css'
import '../../styles/real-chat.css'

const labels: Record<HarnessRun['status'], string> = {
  queued: '排队中',
  running: '正在工作',
  waiting: '等待你的响应',
  completed: '已完成',
  failed: '运行失败',
  stopped: '已停止',
  interrupted: '已中断',
}
const active = (run?: HarnessRun) =>
  !!run && ['queued', 'running', 'waiting'].includes(run.status)
const message = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause)

export function ChatView() {
  const sessionId = useUIStore((state) => state.activeSessionId)
  return <RealChat key={sessionId} sessionId={sessionId} />
}

function RealChat({ sessionId }: { sessionId: string }) {
  const session = useUIStore((state) =>
    state.sessions.find((entry) => entry.id === sessionId),
  )
  const project = useUIStore((state) =>
    state.projects.find((entry) => entry.id === session?.projectId),
  )
  const [record, setRecord] = useState<HarnessRun>()
  const [runId, setRunId] = useState(session?.realRunId)
  const draft = useUIStore((state) => state.composerDraft)
  const setDraft = useUIStore((state) => state.setComposerDraft)
  const [error, setError] = useState('')
  const [model, setModel] = useState('正在连接服务…')
  const [busy, setBusy] = useState(false)
  const [plan, setPlan] = useState(false)
  const [liveOpen, setLiveOpen] = useState(false)
  const sending = useRef(false)
  const tail = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)

  useEffect(() => {
    const controller = new AbortController()
    void readHarnessServiceStatus(controller.signal).then((status) => {
      if (controller.signal.aborted) return
      if (status.kind === 'connected') setModel(status.model)
      else setError('无法连接 Harness 服务，请检查服务后刷新。')
    })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    if (!runId) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      try {
        const run = await readHarnessRun(runId, controller.signal)
        if (controller.signal.aborted) return
        setRecord(run)
        setModel(run.model)
        useUIStore.setState((state) => ({
          sessions: state.sessions.map((entry) =>
            entry.id === sessionId
              ? {
                  ...entry,
                  realRunId: run.id,
                  model: run.model,
                  status:
                    run.status === 'waiting'
                      ? 'waiting'
                      : active(run)
                        ? 'running'
                        : run.status === 'failed'
                          ? 'error'
                          : 'idle',
                  lastEvent: labels[run.status],
                }
              : entry,
          ),
        }))
        if (active(run)) timer = setTimeout(() => void refresh(), 700)
      } catch (cause) {
        if (!controller.signal.aborted) setError(message(cause))
      }
    }
    void refresh()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [runId, sessionId])

  useEffect(() => {
    if (atBottom.current) tail.current?.scrollIntoView({ block: 'end' })
  }, [record, busy])

  async function send(text = draft) {
    const prompt = text.trim()
    if (
      !prompt ||
      sending.current ||
      active(record) ||
      (!!runId && !record) ||
      !project ||
      !session
    )
      return
    sending.current = true
    setBusy(true)
    setError('')
    try {
      let next: { id: string }
      if (record) {
        const preview = await previewHarnessResume(record.id)
        if (!preview.eligible || preview.unknownOutcomes?.length)
          throw new Error(
            preview.blockedReason ||
              '此运行存在结果未知的工具调用，请通过运行记录预览并核实后续接。',
          )
        next = await resumeHarnessRun(record.id, prompt)
      } else {
        const workspaces = await listHarnessWorkspaces(
          new AbortController().signal,
        )
        let workspace = workspaces.find(
          (entry) =>
            entry.path.replace(/\\/g, '/').toLowerCase() ===
            project.path.replace(/\\/g, '/').toLowerCase(),
        )
        if (!workspace) {
          workspace = await bindHarnessWorkspace(project.id, project.path)
        }
        next = await startHarnessRun(
          workspace,
          prompt,
          plan ? 'plan' : undefined,
        )
      }
      useUIStore.setState((state) => ({
        sessions: state.sessions.map((entry) =>
          entry.id === sessionId
            ? {
                ...entry,
                realRunId: next.id,
                title: !record ? prompt.slice(0, 36) : entry.title,
                status: 'running',
                updatedAt: Date.now(),
              }
            : entry,
        ),
        composerDraft: '',
      }))
      setRecord(undefined)
      setRunId(next.id)
      setDraft('')
    } catch (cause) {
      setError(message(cause))
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  async function stop() {
    if (!record || !active(record)) return
    try {
      await stopHarnessRun(record.id)
    } catch (cause) {
      setError(message(cause))
    }
  }

  if (!session || !project)
    return <div className="empty-state">从左侧新建会话开始。</div>
  const requests = new Map<string, RequestCard>()
  for (const row of record?.events ?? [])
    if (row.event.type === 'request')
      requests.set(row.event.request.id, row.event.request)
  const transcript =
    record?.transcript?.filter(
      (item) =>
        (item.role === 'user' && !item.origin) || item.role === 'assistant',
    ) ?? []
  const lastModelStart =
    record?.events.reduce(
      (last, row, index) =>
        row.event.type === 'activity' &&
        row.event.label.startsWith('Model step') &&
        row.event.status === 'running'
          ? index
          : last,
      -1,
    ) ?? -1
  const streamed = active(record)
    ? record?.events
        .slice(lastModelStart + 1)
        .flatMap((row) => (row.event.type === 'text' ? [row.event.text] : []))
        .join('')
    : ''
  const submit = (event: FormEvent) => {
    event.preventDefault()
    void send()
  }
  return (
    <div className="chat-view real-chat">
      <div className="real-chat-service">
        <span>
          {model} · {project.path}
        </span>
        <button className="btn btn-sm" onClick={() => setLiveOpen(true)}>
          运行记录
        </button>
      </div>
      <HarnessRunModal open={liveOpen} onClose={() => setLiveOpen(false)} />
      <div
        className="chat-scroll"
        onScroll={(event) => {
          const el = event.currentTarget
          atBottom.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 100
        }}
      >
        <div className="chat-inner">
          {!runId && (
            <div className="empty-state">
              <h1>开始处理这个项目</h1>
              <p>发送任务，与 {model} 一起工作。</p>
              {session.messages.length > 0 && (
                <p>此会话包含历史演示内容，新消息将创建真实运行。</p>
              )}
            </div>
          )}
          {transcript.map(
            (item, index) =>
              item.content && (
                <article
                  className={'real-message real-message-' + item.role}
                  key={index}
                >
                  <strong>{item.role === 'user' ? '你' : record?.model}</strong>
                  <Markdown source={item.content} />
                </article>
              ),
          )}
          {streamed && transcript.at(-1)?.content !== streamed && (
            <article className="real-message">
              <strong>{record?.model}</strong>
              <Markdown source={streamed} />
            </article>
          )}
          {record && (
            <>
              <div role="status" className="real-run-status">
                {labels[record.status]} · <code>{record.id}</code>
              </div>
              {record.status === 'waiting' &&
                [...requests.values()]
                  .filter((request) => request.status === 'pending')
                  .map((request) => (
                    <HarnessRequest
                      key={record.id + request.id}
                      runId={record.id}
                      request={request}
                    />
                  ))}
              {record.events
                .filter((row) => row.event.type === 'error')
                .map(
                  (row) =>
                    row.event.type === 'error' && (
                      <p role="alert" key={row.seq}>
                        {row.event.message}
                      </p>
                    ),
                )}
              <details className="real-events">
                <summary>工具与运行活动</summary>
                {record.events.map(
                  (row) =>
                    row.event.type === 'activity' &&
                    ![
                      'System context snapshot',
                      'Model token usage',
                      'Estimated model token usage',
                    ].includes(row.event.label) && (
                      <p key={row.seq}>
                        {row.event.label} · {row.event.status}
                        <br />
                        {row.event.detail}
                      </p>
                    ),
                )}
              </details>
            </>
          )}
          {busy && <p role="status">正在提交任务…</p>}
          {runId && !record && !busy && !error && (
            <p role="status">正在读取运行记录…</p>
          )}
          {error && <p role="alert">{error}</p>}
          <div ref={tail} />
        </div>
      </div>
      <form className="real-composer" onSubmit={submit}>
        <textarea
          aria-label="发送消息"
          placeholder="描述你想完成的任务…"
          value={draft}
          disabled={busy || (!!runId && !record)}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault()
              void send()
            }
          }}
        />
        <div className="real-composer-footer">
          <span>{model} · 操作按服务策略审批</span>
          {!runId && (
            <label>
              <input
                type="checkbox"
                checked={plan}
                onChange={(event) => setPlan(event.target.checked)}
              />
              计划模式
            </label>
          )}
          {record && (
            <span>
              {record.metadata?.executionPolicy?.mode === 'plan'
                ? '计划模式'
                : '执行模式'}
            </span>
          )}
          {active(record) ? (
            <button type="button" className="btn" onClick={() => void stop()}>
              <Square size={16} />
              停止
            </button>
          ) : (
            <button
              type="submit"
              className="btn btn-primary"
              disabled={busy || !draft.trim() || (!!runId && !record)}
            >
              <ArrowUp size={16} />
              发送
            </button>
          )}
        </div>
      </form>
    </div>
  )
}
