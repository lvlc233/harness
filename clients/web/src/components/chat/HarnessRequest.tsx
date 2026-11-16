import { useRef, useState, type FormEvent } from 'react'
import type { RequestCard } from '../../../../../src/domain/protocol'
import { respondToHarnessRequest, type HarnessResponse } from '../../lib/harness-runtime'

export function HarnessRequest({ runId, request }: { runId: string; request: RequestCard }) {
  const submitted = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function submit(response: HarnessResponse) {
    if (submitted.current) return
    submitted.current = true
    setBusy(true)
    setError('')
    try {
      await respondToHarnessRequest(runId, request.id, response)
    } catch (cause) {
      submitted.current = false
      setBusy(false)
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  function answer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (request.kind !== 'input') return
    const data = new FormData(event.currentTarget)
    const answers = Object.fromEntries(request.fields.map(({ id }) => [id, String(data.get(id) ?? '')]))
    if (request.fields.some(({ id, required }) => required && !answers[id].trim())) {
      setError('请填写所有必填项。')
      return
    }
    void submit({ answers })
  }

  return (
    <section className="harness-live-request" aria-label={request.title}>
      <strong>{request.title}</strong>
      <p>请求 ID · {request.id}</p>
      {request.description && <p>{request.description}</p>}
      {request.kind === 'approval' ? (
        <>
          {request.command && <pre>{request.command}</pre>}
          <div className="harness-live-actions">
            <button type="button" className="btn" disabled={busy} onClick={() => void submit({ decision: 'deny' })}>拒绝</button>
            <button type="button" className="btn" disabled={busy} onClick={() => void submit({ decision: 'allow-once' })}>仅允许本次</button>
          </div>
        </>
      ) : (
        <form onSubmit={answer}>
          {request.fields.map((field) => (
            <label key={field.id}>
              {field.label}{field.required && '（必填）'}
              {field.description && <small>{field.description}</small>}
              {field.options?.length ? (
                <select name={field.id} required={field.required} disabled={busy} defaultValue="">
                  <option value="">请选择</option>
                  {field.options.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
                </select>
              ) : field.multiline ? (
                <textarea name={field.id} required={field.required} disabled={busy} rows={3} />
              ) : (
                <input name={field.id} required={field.required} disabled={busy} />
              )}
            </label>
          ))}
          <button type="submit" className="btn" disabled={busy}>提交回答</button>
        </form>
      )}
      {busy && <p role="status">正在等待服务更新请求状态…</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
