import { useEffect, useState } from 'react'
import { BarChart3, Coins, RefreshCw } from 'lucide-react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { compactNumber, formatTokens, money } from '@new-harness/client-ui-core/format'
import { readUsage } from '@new-harness/client-ui-core/harness-runtime'
import type { UsagePayload } from '@new-harness/client-ui-core/harness-runtime'

/**
 * 用量视图：当前会话的真实 token 与成本，按模型与构成阶段拆分。
 *
 * 数据来自 `GET /api/usage`；没有价格表时只报 token 与 unknownCalls，不猜金额。
 */
export function InsightsView() {
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const session = useUIStore((state) => state.sessions.find((entry) => entry.id === state.activeSessionId))
  const [usage, setUsage] = useState<UsagePayload | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [loading, setLoading] = useState(false)

  const load = async (): Promise<void> => {
    setLoading(true)
    try {
      setUsage(await readUsage())
      setError(undefined)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [activeSessionId])

  const total = usage === undefined ? 0 : usage.inputTokens + usage.outputTokens
  const cell = { padding: '6px 10px', borderBottom: '1px solid var(--line)', fontSize: 12 } as const
  const headCell = { ...cell, color: 'var(--text-3)', fontWeight: 500 } as const

  return (
    <div className="view-shell">
      <header className="view-head">
        <div className="view-title">
          <span className="view-eyebrow">USAGE</span>
          <h1>用量 <span className="chip mono">当前会话</span></h1>
          <span className="view-path">
            {session?.title ?? '未选择会话'}
            {session?.mode === undefined ? '' : ` · 构成模式 ${session.mode}`}
          </span>
        </div>
        <div className="view-actions">
          <span className="chip mono">{usage?.calls ?? 0} 次模型调用</span>
          <button type="button" className="btn btn-sm" disabled={loading} onClick={() => void load()}>
            <RefreshCw size={12} /> 刷新
          </button>
        </div>
      </header>

      <div className="view-scroll">
        {error !== undefined && (
          <div className="ext-note" style={{ borderColor: 'var(--danger)' }}>
            <BarChart3 size={13} />
            <span>用量读取失败：{error}</span>
          </div>
        )}

        {usage !== undefined && usage.calls === 0 && (
          <div className="ext-note">
            <BarChart3 size={13} />
            <span>当前会话还没有带 usage 的模型调用。发消息后这里会按模型与构成阶段统计 token。</span>
          </div>
        )}

        {usage !== undefined && usage.calls > 0 && (
          <>
            <section className="settings-card" style={{ marginBottom: 12 }}>
              <h3>总览</h3>
              <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', marginTop: 6 }}>
                <span><b className="mono">{formatTokens(usage.inputTokens)}</b> 输入</span>
                <span><b className="mono">{formatTokens(usage.outputTokens)}</b> 输出</span>
                <span><b className="mono">{compactNumber(total)}</b> 总 token</span>
                <span>
                  <Coins size={12} />{' '}
                  {usage.total === undefined
                    ? <span>未知成本（没有 pricing.json 或模型无价格）</span>
                    : <b className="mono">{money(usage.total)} {usage.currency ?? ''}</b>}
                </span>
                {usage.unknownCalls > 0 && <span className="chip" data-tone="warning">{usage.unknownCalls} 次调用无价格</span>}
              </div>
            </section>

            <section className="settings-card" style={{ marginBottom: 12 }}>
              <h3>按模型</h3>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr>
                    <th style={headCell}>模型</th>
                    <th style={headCell}>调用</th>
                    <th style={headCell}>输入</th>
                    <th style={headCell}>输出</th>
                    <th style={headCell}>成本</th>
                  </tr>
                </thead>
                <tbody>
                  {usage.models.map((row) => (
                    <tr key={row.model}>
                      <td style={cell} className="mono">{row.model}</td>
                      <td style={cell}>{row.calls}</td>
                      <td style={cell}>{formatTokens(row.inputTokens)}</td>
                      <td style={cell}>{formatTokens(row.outputTokens)}</td>
                      <td style={cell}>{row.total === undefined ? '—' : `${money(row.total)} ${usage.currency ?? ''}`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>

            <section className="settings-card">
              <h3>按构成阶段</h3>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr>
                    <th style={headCell}>节点</th>
                    <th style={headCell}>类型</th>
                    <th style={headCell}>调用</th>
                    <th style={headCell}>输入</th>
                    <th style={headCell}>输出</th>
                  </tr>
                </thead>
                <tbody>
                  {usage.byNode.map((row) => (
                    <tr key={row.node}>
                      <td style={cell} className="mono">{row.node}</td>
                      <td style={cell}>{row.phase ?? '—'}</td>
                      <td style={cell}>{row.calls}</td>
                      <td style={cell}>{formatTokens(row.inputTokens)}</td>
                      <td style={cell}>{formatTokens(row.outputTokens)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="form-hint" style={{ marginTop: 8 }}>
                节点来自会话记录里的 `step/start.node`；模型调用没带 usage 时不计入。
              </p>
            </section>
          </>
        )}
      </div>
    </div>
  )
}
