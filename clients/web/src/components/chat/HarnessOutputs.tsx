import { useMemo, useState } from 'react'
import type { HarnessRun } from '../../../../../src/domain/harness'
import { readHarnessOutput, type HarnessOutputPage } from '../../lib/harness-runtime'

function retainedOutputId(content: string) {
  const marker = /\n\[middle output omitted; retained as ([a-f\d]{64}); use read_output with this id and character offset (\d+) to continue\]\n/g
  for (const match of content.matchAll(marker)) {
    if (match.index === Number(match[2])) return match[1]
  }
  try {
    const result = JSON.parse(content)?.error
    if (result?.readWith === 'read_output' && result.messageTruncated === true &&
        typeof result.outputId === 'string' && /^[a-f\d]{64}$/.test(result.outputId)) return result.outputId
  } catch {
    // Ordinary tool output does not use a JSON error envelope.
  }
}

export function HarnessOutputs({ run }: { run: HarnessRun }) {
  const outputs = useMemo(() => {
    const calls = new Map(run.transcript?.flatMap((message) => message.role === 'assistant'
      ? (message.tool_calls ?? []).map((call) => [call.id, call.function.name] as const)
      : []))
    return new Map(run.transcript?.flatMap((message) => {
      if (message.role !== 'tool' || typeof message.content !== 'string') return []
      const id = retainedOutputId(message.content)
      return id ? [[id, calls.get(message.tool_call_id ?? '') ?? '工具'] as const] : []
    }))
  }, [run.transcript])
  const [page, setPage] = useState<HarnessOutputPage>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  async function read(id: string, offset = 0) {
    if (loading) return
    setLoading(true)
    setError('')
    try {
      setPage(await readHarnessOutput(run.id, id, offset))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }

  if (!outputs.size) return null
  return (
    <section className="harness-live-request" aria-label="保留的工具输出">
      <strong>保留的工具输出</strong>
      <ul>
        {[...outputs].map(([id, tool]) => (
          <li key={id}>
            <button type="button" className="btn" disabled={loading} onClick={() => void read(id)}>
              查看 {tool} 输出 · {id.slice(0, 8)}
            </button>
          </li>
        ))}
      </ul>
      {loading && <p role="status">正在读取输出…</p>}
      {error && <p role="alert">{error}</p>}
      {page && (
        <>
          <p>字符偏移 {page.offset} · 共 {page.totalChars} 字符</p>
          <pre>{page.text}</pre>
          {page.offset > 0 && (
            <button type="button" className="btn" disabled={loading} onClick={() => void read(page.id)}>返回首页</button>
          )}
          {page.nextOffset !== null && (
            <button type="button" className="btn" disabled={loading} onClick={() => void read(page.id, page.nextOffset ?? 0)}>
              下一页输出
            </button>
          )}
        </>
      )}
    </section>
  )
}
