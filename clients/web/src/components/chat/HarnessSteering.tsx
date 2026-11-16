import { useRef, useState, type FormEvent } from 'react'
import type { HarnessRun } from '../../../../../src/domain/harness'
import { steerHarnessRun } from '../../lib/harness-runtime'

const statusLabels = {
  queued: '已排队',
  delivered: '已交付',
  rejected: '未交付',
  withdrawn: '已撤回',
}

export function HarnessSteering({ run, stopping }: { run: HarnessRun; stopping: boolean }) {
  const [prompt, setPrompt] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const inFlight = useRef(false)
  const canSend = !stopping && run.capabilities?.steering && (run.status === 'running' || run.status === 'waiting')

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const instruction = prompt.trim()
    if (!canSend || inFlight.current || !instruction) return
    inFlight.current = true
    setBusy(true)
    setError('')
    try {
      await steerHarnessRun(run.id, instruction)
      setPrompt('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  if (!canSend && !run.steering?.length && !error) return null

  return (
    <section className="harness-live-request" aria-label="补充指令">
      {canSend && (
        <form onSubmit={submit}>
          <label htmlFor="harness-steer-prompt">补充指令</label>
          <textarea id="harness-steer-prompt" value={prompt} rows={2} required maxLength={32000}
            disabled={busy} onChange={(event) => setPrompt(event.target.value)} />
          <button type="submit" className="btn" disabled={busy || !prompt.trim()}>
            {busy ? '正在发送…' : '发送补充指令'}
          </button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      {!!run.steering?.length && (
        <ul>
          {run.steering.map((instruction) => (
            <li key={instruction.id}>{statusLabels[instruction.status]} · {instruction.text}</li>
          ))}
        </ul>
      )}
    </section>
  )
}
