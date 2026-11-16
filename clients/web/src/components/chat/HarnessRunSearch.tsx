import { useEffect, useState, type FormEvent } from 'react'
import { searchHarnessRuns, type HarnessRunMatch } from '../../lib/harness-runtime'

export function HarnessRunSearch({ workspaceId, disabled, onSelect }: {
  workspaceId: string
  disabled: boolean
  onSelect: (id: string) => void
}) {
  const [query, setQuery] = useState('')
  const [submitted, setSubmitted] = useState<{ query: string }>()
  const [matches, setMatches] = useState<HarnessRunMatch[]>()
  const [error, setError] = useState('')

  useEffect(() => {
    if (!submitted) return
    const controller = new AbortController()
    searchHarnessRuns(workspaceId, submitted.query, controller.signal).then(
      (results) => { if (!controller.signal.aborted) setMatches(results) },
      (cause: unknown) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause))
      },
    )
    return () => controller.abort()
  }, [workspaceId, submitted])

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (disabled || !query.trim()) return
    setMatches(undefined)
    setError('')
    setSubmitted({ query: query.trim() })
  }

  return (
    <section aria-label="搜索运行记录" className="harness-live-history">
      <form onSubmit={search}>
        <label htmlFor="harness-run-query">搜索运行记录</label>
        <div className="harness-live-lookup">
          <input id="harness-run-query" value={query} onChange={(event) => setQuery(event.target.value)} maxLength={1000} required />
          <button type="submit" className="btn" disabled={disabled || !query.trim()}>搜索记录</button>
        </div>
      </form>
      {submitted && !matches && !error && <p role="status">正在搜索运行记录…</p>}
      {error && <p role="alert">{error}</p>}
      {matches?.length === 0 && <p role="status">没有找到匹配的运行记录。</p>}
      {!!matches?.length && (
        <ol>
          {matches.map((match) => (
            <li key={match.id}>
              <button className="btn" type="button" disabled={disabled} onClick={() => onSelect(match.id)}>
                <strong>{match.excerpt}</strong>
                <span>{match.id}</span>
              </button>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}
