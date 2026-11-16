import { useState } from 'react'
import { readHarnessUsage, type HarnessRunUsage } from '../../lib/harness-runtime'

export function HarnessUsage({ runId }: { runId: string }) {
  const [usage, setUsage] = useState<HarnessRunUsage>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  async function load() {
    setLoading(true)
    setError('')
    try {
      setUsage(await readHarnessUsage(runId))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }

  const hasReportedUsage = usage && (usage.reportedModelCalls > 0 || usage.reportedCompactions > 0)
  const cost = usage?.cost

  return (
    <section aria-label="模型用量" className="harness-live-request">
      {usage ? (
        <>
          <strong>模型用量</strong>
          {hasReportedUsage ? (
            <p>提供方报告 · 输入 {usage.inputTokens.toLocaleString()} · 输出 {usage.outputTokens.toLocaleString()} · 总计 {usage.totalTokens.toLocaleString()} tokens</p>
          ) : <p>服务没有记录提供方报告的 token 用量。</p>}
          {usage.unreportedModelCalls > 0 && <p>有 {usage.unreportedModelCalls} 次模型调用未报告用量。</p>}
          <p>用量包含续接时继承的上下文记录。</p>
          {cost && cost.pricedCalls > 0
            ? <p>{cost.unpricedCalls > 0 ? '已知费用小计' : '已记录费用'} · USD {cost.usd.toLocaleString(undefined, { maximumSignificantDigits: 8 })}</p>
            : <p>费用未知。</p>}
          {!!cost?.unpricedCalls && <p>有 {cost.unpricedCalls} 次调用的费用未知。</p>}
        </>
      ) : (
        <button type="button" className="btn" disabled={loading} onClick={() => void load()}>
          {loading ? '正在读取用量…' : '查看用量'}
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
