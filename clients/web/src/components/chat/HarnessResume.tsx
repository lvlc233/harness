import { useEffect, useRef, useState, type FormEvent } from 'react'
import { previewHarnessResume, resumeHarnessRun, type HarnessResumePreview } from '../../lib/harness-runtime'

export function HarnessResume({ runId, onResumed }: { runId: string; onResumed: (id: string) => void }) {
  const [preview, setPreview] = useState<HarnessResumePreview>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [prompt, setPrompt] = useState('')
  const [execute, setExecute] = useState(false)
  const [acknowledged, setAcknowledged] = useState(false)
  const inFlight = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const unknown = preview?.unknownOutcomes ?? []
  const canResume = preview?.eligible && (!unknown.length || acknowledged)
  const switchToExecution = execute && preview?.canSwitchToExecution

  async function perform(operation: () => Promise<void>) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setError('')
    try {
      await operation()
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(false)
    }
  }

  function inspect() {
    setPreview(undefined)
    setAcknowledged(false)
    setExecute(false)
    void perform(async () => {
      const result = await previewHarnessResume(runId)
      if (mounted.current) setPreview(result)
    })
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canResume || !prompt.trim()) return
    void perform(async () => {
      const { id } = await resumeHarnessRun(runId, prompt.trim(), switchToExecution ? 'execute' : undefined)
      if (mounted.current) onResumed(id)
    })
  }

  return (
    <section className="harness-live-request" aria-label="续接运行">
      <div className="harness-live-actions">
        <button type="button" className="btn" disabled={busy} onClick={inspect}>预览续接</button>
      </div>
      {error && <p role="alert">{error}</p>}
      {preview?.blockedReason && <p role="status">{preview.blockedReason}</p>}
      {preview?.unknownOutcomes === null && <p>没有可供核对的历史工具结果。</p>}
      {unknown.length > 0 && (
        <div>
          <p>以下历史工具调用的结果未知。请先核实实际副作用。</p>
          <ul>
            {unknown.map((call) => (
              <li key={call.messageIndex + ':' + call.callId}>
                {call.toolName} · {call.callId}{call.targetPath && <> · {call.targetPath}</>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {preview?.eligible && (
        <form onSubmit={submit}>
          {preview.canSwitchToExecution && (
            <>
              <label htmlFor="harness-resume-mode">续接模式</label>
              <select id="harness-resume-mode" value={execute ? 'execute' : 'plan'} disabled={busy}
                onChange={(event) => setExecute(event.target.value === 'execute')}>
                <option value="plan">继续计划</option>
                <option value="execute">转入执行</option>
              </select>
            </>
          )}
          {preview.mode === 'plan' && preview.canSwitchToExecution === false && <p>当前服务仅允许继续计划。</p>}
          <label htmlFor="harness-resume-prompt">后续指令</label>
          <textarea id="harness-resume-prompt" rows={3} maxLength={32000} value={prompt} required
            onChange={(event) => setPrompt(event.target.value)} />
          {unknown.length > 0 && (
            <label className="harness-live-resume-ack">
              <input type="checkbox" checked={acknowledged} required
                onChange={(event) => setAcknowledged(event.target.checked)} />
              我已核实这些调用的实际副作用
            </label>
          )}
          <button type="submit" className="btn" disabled={busy || !canResume || !prompt.trim()}>
            {switchToExecution ? '转入执行' : '续接运行'}
          </button>
        </form>
      )}
    </section>
  )
}
