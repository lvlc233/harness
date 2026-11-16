import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import type { HarnessRun } from '../../../../../src/domain/harness'
import type { RequestCard } from '../../../../../src/domain/protocol'
import { projectPlan } from '../../../../../src/domain/task-plan'
import { bindHarnessWorkspace, listHarnessWorkspaces, listRecentHarnessRuns, readHarnessRun, readHarnessServiceStatus, startHarnessRun, stopHarnessRun, streamHarnessEvents, type HarnessRunSummary, type HarnessServiceStatus, type HarnessWorkspace } from '../../lib/harness-runtime'
import { Modal } from '../ui/Modal'
import { HarnessSteering } from './HarnessSteering'
import { HarnessRequest } from './HarnessRequest'
import { HarnessResume } from './HarnessResume'
import { HarnessRunSearch } from './HarnessRunSearch'
import { HarnessOutputs } from './HarnessOutputs'
import { HarnessUsage } from './HarnessUsage'
import '../../styles/harness-live.css'

const statusLabels: Record<HarnessRun['status'], string> = {
  queued: '排队中',
  running: '运行中',
  waiting: '等待响应',
  completed: '已完成',
  failed: '运行失败',
  stopped: '已停止',
  interrupted: '已中断',
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function isActive(status: HarnessRun['status']) {
  return status === 'queued' || status === 'running' || status === 'waiting'
}

function serviceMessage(status?: HarnessServiceStatus) {
  if (!status) return '正在检查本地 Harness 服务…'
  if (status.kind === 'disconnected') return '无法连接本地 Harness 服务。请运行 npm start 或 harness serve，再重新检查。'
  if (status.kind !== 'connected') return '当前地址未返回有效的 Harness 服务状态。请从本地 Harness 服务或开发代理打开工作台。'
  if (status.closing) return '服务正在关闭，请重新启动后再检查。'
  if (!status.storageHealthy) return '运行存储不可用。请查看服务终端中的错误，修复后再检查。'
  if (!status.accepting) return '服务当前不接收新运行，请稍后重新检查。'
  return '服务可接收新运行。'
}

export function HarnessRunModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [serviceStatus, setServiceStatus] = useState<HarnessServiceStatus>()
  const [serviceCheck, setServiceCheck] = useState(0)
  const [workspace, setWorkspace] = useState('')
  const [workspaces, setWorkspaces] = useState<HarnessWorkspace[]>()
  const [workspaceError, setWorkspaceError] = useState('')
  const [binding, setBinding] = useState(false)
  const [bindError, setBindError] = useState('')
  const [prompt, setPrompt] = useState('')
  const [planMode, setPlanMode] = useState(false)
  const [lookupId, setLookupId] = useState('')
  const [selected, setSelected] = useState<{ id: string }>()
  const [record, setRecord] = useState<HarnessRun>()
  const [starting, setStarting] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [historyRequest, setHistoryRequest] = useState<{ workspace: string }>()
  const [history, setHistory] = useState<HarnessRunSummary[]>()
  const [historyError, setHistoryError] = useState('')
  const [confirmStop, setConfirmStop] = useState<string>()
  const [stopping, setStopping] = useState<string>()
  const [stopError, setStopError] = useState<{ id: string; message: string }>()
  const stopInFlight = useRef(false)
  const boundWorkspace = workspaces?.find(({ id }) => id === workspace)
  const serviceUnavailable = serviceStatus !== undefined && (serviceStatus.kind !== 'connected' ||
    !serviceStatus.accepting || serviceStatus.closing || !serviceStatus.storageHealthy)

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    setWorkspaceError('')
    void readHarnessServiceStatus(controller.signal).then((status) => {
      if (!controller.signal.aborted) setServiceStatus(status)
    }, () => {
      if (!controller.signal.aborted) setServiceStatus({ kind: 'invalid' })
    })
    listHarnessWorkspaces(controller.signal).then(
      (bindings) => { if (!controller.signal.aborted) setWorkspaces(bindings) },
      (cause) => { if (!controller.signal.aborted) setWorkspaceError(errorMessage(cause)) },
    )
    return () => controller.abort()
  }, [open, serviceCheck])

  useEffect(() => {
    if (!open || !historyRequest) return
    const controller = new AbortController()
    listRecentHarnessRuns(historyRequest.workspace, controller.signal).then(
      (runs) => { if (!controller.signal.aborted) setHistory(runs) },
      (cause) => { if (!controller.signal.aborted) setHistoryError(errorMessage(cause)) },
    )
    return () => controller.abort()
  }, [open, historyRequest])

  function loadHistory() {
    if (!boundWorkspace) return
    setHistory(undefined)
    setHistoryError('')
    setHistoryRequest({ workspace: boundWorkspace.id })
  }

  function chooseWorkspace(id: string) {
    setWorkspace(id)
    setHistoryRequest(undefined)
    setHistory(undefined)
    setHistoryError('')
  }

  async function bind(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (binding) return
    const form = event.currentTarget
    const data = new FormData(form)
    setBinding(true)
    setBindError('')
    try {
      const added = await bindHarnessWorkspace(String(data.get('id')).trim(), String(data.get('path')).trim())
      setWorkspaces((current) => [...(current ?? []).filter(({ id }) => id !== added.id), added]
        .sort((a, b) => a.id.localeCompare(b.id)))
      chooseWorkspace(added.id)
      form.reset()
      form.closest('details')?.removeAttribute('open')
    } catch (cause) {
      setBindError(errorMessage(cause))
    } finally {
      setBinding(false)
    }
  }

  useEffect(() => {
    if (!open || !selected) return
    const { id } = selected
    const controller = new AbortController()
    const { signal } = controller
    let view: HarnessRun | undefined
    let statusTimer: number | undefined
    let snapshotVersion = 0

    async function refresh() {
      const version = ++snapshotVersion
      const result = await readHarnessRun(id, signal)
      if (signal.aborted || version !== snapshotVersion) return
      const last = result.events.at(-1)?.seq ?? 0
      const streamed = view?.events.filter(({ seq }) => seq > last) ?? []
      view = streamed.length ? { ...result, events: [...result.events, ...streamed] } : result
      setRecord(view)
      setLoading(false)
      setHistory((current) => current?.some((run) => run.id === result.id && run.status !== result.status)
        ? current.map((run) => run.id === result.id ? { ...run, status: result.status } : run)
        : current)
      if (!isActive(result.status)) setStopping((current) => current === result.id ? undefined : current)
    }

    async function follow() {
      await refresh()
      for (let reconnects = 0; view && isActive(view.status) && !signal.aborted; reconnects++) {
        if (reconnects > 2) throw new Error('运行事件连接已中断。请重新打开运行记录。')
        const after = view.events.at(-1)?.seq ?? 0
        try {
          await streamHarnessEvents(id, after, signal, (rows) => {
            if (!view || signal.aborted) return
            const last = view.events.at(-1)?.seq ?? 0
            const added = rows.filter(({ seq }) => seq > last)
            if (!added.length) return
            const status = view.status
            view = { ...view, events: [...view.events, ...added] }
            setRecord(view)
            if (statusTimer === undefined && added.some(({ event }) =>
              event.type === 'request' || event.type === 'run' || (event.type === 'activity' && (status === 'queued' || event.label.startsWith('补充指令'))))) {
              statusTimer = window.setTimeout(() => {
                statusTimer = undefined
                void refresh().catch(() => {})
              }, 250)
            }
          })
        } catch {
          if (signal.aborted) return
        }
        window.clearTimeout(statusTimer)
        statusTimer = undefined
        if (signal.aborted) return
        try {
          await refresh()
        } catch (cause) {
          if (signal.aborted) return
          if (reconnects === 2) throw cause
        }
        if (view && isActive(view.status)) await new Promise((resolve) => window.setTimeout(resolve, 400))
      }
    }

    void follow().catch((cause: unknown) => {
      if (signal.aborted) return
      setError(errorMessage(cause))
      setLoading(false)
    })
    return () => {
      controller.abort()
      window.clearTimeout(statusTimer)
    }
  }, [open, selected])

  function load(id: string) {
    setConfirmStop(undefined)
    setStopError(undefined)
    setError('')
    setRecord(undefined)
    setLoading(true)
    setSelected({ id })
  }

  async function stop(run: HarnessRun) {
    if (stopInFlight.current) return
    stopInFlight.current = true
    setConfirmStop(undefined)
    setStopError(undefined)
    setStopping(run.id)
    try {
      await stopHarnessRun(run.id)
      setHistoryRequest((current) => current?.workspace === run.workspaceId ? { ...current } : current)
    } catch (cause) {
      setStopError({ id: run.id, message: errorMessage(cause) })
      setStopping(undefined)
    } finally {
      setSelected((current) => current?.id === run.id ? { ...current } : current)
      stopInFlight.current = false
    }
  }

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (starting || serviceUnavailable || !boundWorkspace || !prompt.trim()) return
    setSelected(undefined)
    setRecord(undefined)
    setLoading(false)
    setError('')
    setStarting(true)
    try {
      const { id } = await startHarnessRun(boundWorkspace, prompt.trim(), planMode ? 'plan' : undefined)
      setLookupId(id)
      load(id)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setStarting(false)
    }
  }

  const text = record?.events.flatMap(({ event }) => (event.type === 'text' ? [event.text] : [])).join('')
  const plan = useMemo(() => projectPlan(record?.transcript), [record?.transcript])
  const effectiveMode = record?.metadata?.executionPolicy?.mode ?? record?.mode
  const requests = new Map<string, RequestCard>()
  if (record?.status === 'waiting') {
    for (const { event } of record.events) {
      if (event.type === 'request') requests.set(event.request.id, event.request)
    }
  }
  const pending = [...requests.values()].filter((request) => request.status === 'pending')

  return (
    <Modal open={open} onClose={() => {
      setConfirmStop(undefined)
      setWorkspaces(undefined)
      setWorkspaceError('')
      setBindError('')
      onClose()
    }} title="本地 Harness 运行" width={640}>
      <div className="harness-live">
        <div>
          <p role="status" id="harness-service-status">
            {serviceStatus?.kind === 'connected' && <>模型 · {serviceStatus.model}。 </>}
            {serviceMessage(serviceStatus)}
          </p>
          <button type="button" className="btn" onClick={() => setServiceCheck((check) => check + 1)}>重新检查服务</button>
        </div>
        {workspaces && (
          <details>
            <summary>绑定新工作区</summary>
            <form onSubmit={bind}>
              <label htmlFor="harness-bind-id">工作区 ID</label>
              <input id="harness-bind-id" name="id" maxLength={256} required />
              <label htmlFor="harness-bind-path">本机目录绝对路径</label>
              <input id="harness-bind-path" name="path" required />
              <button type="submit" className="btn" disabled={binding}>{binding ? '正在绑定…' : '确认绑定'}</button>
              {bindError && <p role="alert">{bindError}</p>}
            </form>
          </details>
        )}
        <form onSubmit={start}>
          <label htmlFor="harness-workspace">已绑定的工作区</label>
          <select id="harness-workspace" value={boundWorkspace?.id ?? ''} onChange={(event) => chooseWorkspace(event.target.value)}
            aria-describedby={boundWorkspace ? 'harness-workspace-path' : undefined}
            required disabled={starting || !workspaces?.length}>
            <option value="">请选择工作区</option>
            {workspaces?.map(({ id }) => <option key={id} value={id}>{id}</option>)}
          </select>
          {boundWorkspace && <p id="harness-workspace-path">目录 · {boundWorkspace.path}</p>}
          {!workspaces && !workspaceError && <p role="status">正在加载工作区…</p>}
          {workspaceError && <p role="alert">{workspaceError}</p>}
          {workspaces?.length === 0 && <p role="status">暂无已绑定的工作区。</p>}
          <label htmlFor="harness-run-prompt">任务</label>
          <textarea id="harness-run-prompt" value={prompt} onChange={(event) => setPrompt(event.target.value)} required maxLength={32000} rows={3} />
          <label htmlFor="harness-run-mode">运行模式</label>
          <select id="harness-run-mode" value={planMode ? 'plan' : 'default'} onChange={(event) => setPlanMode(event.target.value === 'plan')}>
            <option value="default">服务默认模式</option>
            <option value="plan">计划模式</option>
          </select>
          <button type="submit" className="btn" disabled={starting || serviceUnavailable || !boundWorkspace || !prompt.trim()}>
            {starting ? '正在提交…' : '发起真实运行'}
          </button>
        </form>
        <section aria-label="近期运行" className="harness-live-history">
          <button type="button" className="btn" disabled={!boundWorkspace || starting} onClick={loadHistory}>加载近期运行</button>
          {historyRequest && !history && !historyError && <p role="status">正在加载近期运行…</p>}
          {historyError && <p role="alert">{historyError}</p>}
          {history?.length === 0 && <p role="status">该工作区暂无运行记录。</p>}
          {!!history?.length && (
            <ol>
              {history.map((run) => (
                <li key={run.id}>
                  <button type="button" className="btn" disabled={starting} onClick={() => {
                    setLookupId(run.id)
                    load(run.id)
                  }}>
                    <strong>{run.title || run.prompt || run.id}</strong>
                    <span>{statusLabels[run.status]} · <time dateTime={new Date(run.createdAt).toISOString()}>{new Date(run.createdAt).toLocaleString()}</time></span>
                  </button>
                </li>
              ))}
            </ol>
          )}
        </section>
        {open && boundWorkspace && (
          <HarnessRunSearch key={boundWorkspace.id} workspaceId={boundWorkspace.id} disabled={starting} onSelect={(id) => {
            setLookupId(id)
            load(id)
          }} />
        )}
        <form onSubmit={(event) => {
          event.preventDefault()
          if (!starting && lookupId.trim()) load(lookupId.trim())
        }}>
          <label htmlFor="harness-run-id">运行 ID</label>
          <div className="harness-live-lookup">
            <input id="harness-run-id" value={lookupId} onChange={(event) => setLookupId(event.target.value)} required />
            <button type="submit" className="btn" disabled={starting || loading || !lookupId.trim()}>回查记录</button>
          </div>
        </form>
        {error && <p role="alert">{error}</p>}
        {loading && <p role="status">正在读取运行记录…</p>}
        {record && (
          <section aria-label="运行记录" className="harness-live-result">
            <strong role="status">{statusLabels[record.status]}</strong>
            <span>{record.workspaceId} · {record.model}{effectiveMode && (effectiveMode === 'plan' ? ' · 计划模式' : ' · 执行模式')}</span>
            {(plan.version > 0 || effectiveMode === 'plan') && (
              <section aria-label="运行计划" className="harness-live-request">
                <strong>运行计划</strong>
                {plan.explanation && <p>{plan.explanation}</p>}
                {plan.steps.length ? (
                  <ol>
                    {plan.steps.map(({ step, status }) => (
                      <li key={step}>{step} · {status === 'completed' ? '已完成' : status === 'in_progress' ? '进行中' : '待处理'}</li>
                    ))}
                  </ol>
                ) : <p>服务尚未记录计划步骤。</p>}
              </section>
            )}
            {!isActive(record.status) && (
              <HarnessResume key={'resume:' + record.id} runId={record.id} onResumed={(id) => {
                setLookupId(id)
                load(id)
                setHistoryRequest((current) => current?.workspace === record.workspaceId ? { ...current } : current)
              }} />
            )}
            <HarnessOutputs key={'outputs:' + record.id} run={record} />
            {!isActive(record.status) && <HarnessUsage key={'usage:' + record.id} runId={record.id} />}
            {isActive(record.status) && (
              <div className="harness-live-actions">
                {confirmStop === record.id ? (
                  <>
                    <button type="button" className="btn" onClick={() => setConfirmStop(undefined)}>继续运行</button>
                    <button type="button" className="btn" onClick={() => void stop(record)}>确认停止</button>
                  </>
                ) : (
                  <button type="button" className="btn" disabled={stopping === record.id} onClick={() => setConfirmStop(record.id)}>
                    {stopping === record.id ? '正在停止…' : '停止运行'}
                  </button>
                )}
              </div>
            )}
            {stopError?.id === record.id && <p role="alert">{stopError.message}</p>}
            {stopping !== record.id && pending.map((request) => (
              <HarnessRequest key={record.id + ':' + request.id} runId={record.id} request={request} />
            ))}
            <HarnessSteering key={'steering:' + record.id} run={record} stopping={stopping === record.id} />
            {text && <pre>{text}</pre>}
            <details>
              <summary>服务事件（{record.events.length}）</summary>
              <ol>
                {record.events.map(({ seq, event }) => (
                  <li key={seq}>
                    {event.type === 'activity' ? event.label + ' · ' + event.detail
                      : event.type === 'error' ? event.message
                      : event.type === 'request' ? event.request.title + ' · ' + event.request.id
                      : event.type}
                  </li>
                ))}
              </ol>
            </details>
            {record.events.map(({ seq, event }) => event.type === 'error' && <p key={seq} role="alert">{event.message}</p>)}
          </section>
        )}
      </div>
    </Modal>
  )
}
