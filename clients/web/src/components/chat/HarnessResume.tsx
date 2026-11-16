import { useEffect, useRef, useState, type FormEvent } from 'react'
import { previewHarnessResume, resumeHarnessRun, type HarnessResumePreview } from '../../lib/harness-runtime'

export function HarnessResume({ runId, onResumed }: { runId: string; onResumed: (id: string) => void }) {
  const [preview, setPreview] = useState<HarnessResumePreview>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [prompt, setPrompt] = useState('')
  const [acknowledged, setAcknowledged] = useState(false)
  const inFlight = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const unknown = preview?.unknownOutcomes ?? []
  const canResume = preview?.eligible && (!unknown.length || acknowledged)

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
    void perform(async () => {
      const result = await previewHarnessResume(runId)
      if (mounted.current) setPreview(result)
    })
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canResume || !prompt.trim()) return
    void perform(async () => {
      const { id } = await resumeHarnessRun(runId, prompt.trim())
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
          <button type="submit" className="btn" disabled={busy || !canResume || !prompt.trim()}>续接运行</button>
        </form>
      )}
    </section>
  )
}
