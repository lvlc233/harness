import { useEffect, useState, type FormEvent } from 'react'
import type { HarnessRun } from '../../../../../src/domain/harness'
import type { RequestCard } from '../../../../../src/domain/protocol'
import { listRecentHarnessRuns, readHarnessRun, startHarnessRun, type HarnessRunSummary } from '../../lib/harness-runtime'
import { Modal } from '../ui/Modal'
import { HarnessRequest } from './HarnessRequest'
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

export function HarnessRunModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [workspace, setWorkspace] = useState('')
  const [prompt, setPrompt] = useState('')
  const [lookupId, setLookupId] = useState('')
  const [selected, setSelected] = useState<{ id: string }>()
  const [record, setRecord] = useState<HarnessRun>()
  const [starting, setStarting] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [historyRequest, setHistoryRequest] = useState<{ workspace: string }>()
  const [history, setHistory] = useState<HarnessRunSummary[]>()
  const [historyError, setHistoryError] = useState('')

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
    setHistory(undefined)
    setHistoryError('')
    setHistoryRequest({ workspace: workspace.trim() })
  }

  useEffect(() => {
    if (!open || !selected) return
    const controller = new AbortController()
    let timer: number | undefined
    const read = async () => {
      try {
        const result = await readHarnessRun(selected.id, controller.signal)
        if (controller.signal.aborted) return
        setRecord(result)
        if (['queued', 'running', 'waiting'].includes(result.status)) {
          timer = window.setTimeout(read, 1000)
        }
      } catch (cause) {
        if (!controller.signal.aborted) setError(errorMessage(cause))
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }
    void read()
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [open, selected])

  function load(id: string) {
    setError('')
    setRecord(undefined)
    setLoading(true)
    setSelected({ id })
  }

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (starting || !workspace.trim() || !prompt.trim()) return
    setSelected(undefined)
    setRecord(undefined)
    setLoading(false)
    setError('')
    setStarting(true)
    try {
      const { id } = await startHarnessRun(workspace.trim(), prompt.trim())
      setLookupId(id)
      load(id)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setStarting(false)
    }
  }

  const text = record?.events.flatMap(({ event }) => (event.type === 'text' ? [event.text] : [])).join('')
  const requests = new Map<string, RequestCard>()
  if (record?.status === 'waiting') {
    for (const { event } of record.events) {
      if (event.type === 'request') requests.set(event.request.id, event.request)
    }
  }
  const pending = [...requests.values()].filter((request) => request.status === 'pending')

  return (
    <Modal open={open} onClose={onClose} title="本地 Harness 运行" width={640}>
      <div className="harness-live">
        <form onSubmit={start}>
          <label htmlFor="harness-workspace">已绑定的工作区 ID</label>
          <input id="harness-workspace" value={workspace} onChange={(event) => {
            setWorkspace(event.target.value)
            setHistoryRequest(undefined)
            setHistory(undefined)
            setHistoryError('')
          }} required maxLength={256} />
          <label htmlFor="harness-run-prompt">任务</label>
          <textarea id="harness-run-prompt" value={prompt} onChange={(event) => setPrompt(event.target.value)} required maxLength={32000} rows={3} />
          <button type="submit" className="btn" disabled={starting || !workspace.trim() || !prompt.trim()}>
            {starting ? '正在提交…' : '发起真实运行'}
          </button>
        </form>
        <section aria-label="近期运行" className="harness-live-history">
          <button type="button" className="btn" disabled={!workspace.trim() || starting} onClick={loadHistory}>加载近期运行</button>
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
            <span>{record.workspaceId} · {record.model}</span>
            {pending.map((request) => (
              <HarnessRequest key={record.id + ':' + request.id} runId={record.id} request={request} />
            ))}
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
