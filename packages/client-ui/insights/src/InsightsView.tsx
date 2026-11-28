import { useMemo, useState } from 'react'
import {
  ArrowDownRight,
  ArrowUpRight,
  BarChart3,
  Bot,
  Braces,
  Check,
  Clock3,
  Coins,
  Download,
  FilePenLine,
  Search,
  Sparkles,
  Terminal,
  TrendingUp,
  Wrench,
} from 'lucide-react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { compactNumber, downloadText, formatTokens, money, relativeTime } from '@new-harness/client-ui-core/format'

const ranges = [
  { id: '7', label: '7 天' },
  { id: '14', label: '14 天' },
  { id: '30', label: '30 天' },
] as const

const toolUsage = [
  { name: 'read', label: '读取文件', count: 312, color: 'var(--info)' },
  { name: 'edit', label: '编辑', count: 186, color: 'var(--accent)' },
  { name: 'bash', label: '终端 / 命令', count: 94, color: 'var(--success)' },
  { name: 'grep', label: '搜索', count: 71, color: 'var(--violet)' },
  { name: 'web', label: '联网检索', count: 33, color: 'var(--warning)' },
  { name: 'subagent', label: '子智能体', count: 28, color: 'var(--danger)' },
]

export function InsightsView() {
  const usage = useUIStore((state) => state.usage)
  const sessions = useUIStore((state) => state.sessions)
  const projects = useUIStore((state) => state.projects)
  const models = useUIStore((state) => state.models)
  const setActiveSession = useUIStore((state) => state.setActiveSession)
  const setView = useUIStore((state) => state.setView)
  const pushToast = useUIStore((state) => state.pushToast)
  const range = useUIStore((state) => state.usageRange)
  const setRange = useUIStore((state) => state.setUsageRange)
  const [hover, setHover] = useState<number | null>(null)

  const data = useMemo(() => usage.slice(-Number(range)), [usage, range])
  const totalInput = data.reduce((total, day) => total + day.input, 0)
  const totalOutput = data.reduce((total, day) => total + day.output, 0)
  const totalCache = data.reduce((total, day) => total + day.cache, 0)
  const totalSessions = data.reduce((total, day) => total + day.sessions, 0)
  const totalTokens = totalInput + totalOutput
  const cacheRate = totalInput > 0 ? Math.round((totalCache / totalInput) * 100) : 0

  const chart = useMemo(() => {
    const width = 760
    const height = 236
    const pad = { left: 42, right: 18, top: 18, bottom: 28 }
    const innerW = width - pad.left - pad.right
    const innerH = height - pad.top - pad.bottom
    const max = Math.max(...data.map((day) => day.input + day.output), 1) * 1.15
    const x = (index: number) => pad.left + (data.length === 1 ? innerW / 2 : (index / (data.length - 1)) * innerW)
    const y = (value: number) => pad.top + innerH - (value / max) * innerH
    const totalPoints = data.map((day, index) => `${x(index)},${y(day.input + day.output)}`)
    const outputPoints = data.map((day, index) => `${x(index)},${y(day.output)}`)
    const area = `M ${x(0)},${pad.top + innerH} L ${totalPoints.join(' L ')} L ${x(data.length - 1)},${pad.top + innerH} Z`
    const line = `M ${totalPoints.join(' L ')}`
    const outputLine = `M ${outputPoints.join(' L ')}`
    const grid = [0, 0.25, 0.5, 0.75, 1].map((fraction) => ({
      y: pad.top + innerH - fraction * innerH,
      value: Math.round(max * fraction),
    }))
    return { width, height, pad, x, y, area, line, outputLine, grid, innerW, innerH }
  }, [data])

  const activeDay = hover !== null ? data[hover] : null
  const activeX = hover !== null ? chart.x(hover) : 0
  const labelEvery = data.length > 20 ? 3 : data.length > 10 ? 2 : 1

  const modelBreakdown = useMemo(() => {
    const weights = [
      { model: models[0], share: 0.62 },
      { model: models[1], share: 0.27 },
      { model: models[2], share: 0.11 },
    ].filter((entry) => entry.model)
    return weights.map((entry) => {
      const model = entry.model!
      const tokens = Math.round(totalTokens * entry.share)
      const inputShare = tokens * 0.76
      const outputShare = tokens * 0.24
      const modelCost =
        (inputShare / 1_000_000) * model.priceIn + (outputShare / 1_000_000) * model.priceOut
      return { ...entry, tokens, cost: modelCost }
    })
  }, [models, totalTokens])
  const cost = modelBreakdown.reduce((total, entry) => total + entry.cost, 0)

  const exportCsv = () => {
    const rows = ['day,input,output,cache,sessions', ...usage.map((day) => `${day.day},${day.input},${day.output},${day.cache},${day.sessions}`)]
    downloadText('harness-usage.csv', rows.join('\n'), 'text/csv;charset=utf-8')
    pushToast('用量数据已导出为 CSV', 'success')
  }

  const topSessions = sessions
    .slice()
    .sort((a, b) => b.tokens.input + b.tokens.output - (a.tokens.input + a.tokens.output))
    .slice(0, 5)

  return (
    <div className="view-shell">
      <header className="view-head">
        <div className="view-title">
          <span className="view-eyebrow">INSIGHTS</span>
          <h1>用量</h1>
          <span className="view-path">Token、成本与工具耗时</span>
        </div>
        <div className="view-actions">
          <div className="segmented">
            {ranges.map((item) => (
              <button type="button" key={item.id} data-active={range === item.id} onClick={() => setRange(item.id)}>
                {item.label}
              </button>
            ))}
          </div>
          <button type="button" className="btn btn-sm" onClick={exportCsv}>
            <Download size={12} /> 导出 CSV
          </button>
        </div>
      </header>

      <div className="view-scroll">
        <div className="insights-inner">
          <div className="metric-grid four">
            <InsightMetric icon={<Braces size={14} />} label="Token 总量" value={compactNumber(totalTokens)} delta="+18.4%" positive hint={`${formatTokens(totalInput)} 输入 · ${formatTokens(totalOutput)} 输出`} />
            <InsightMetric icon={<Coins size={14} />} label="估算成本" value={money(cost)} delta="+9.2%" hint="按当前模型单价估算" />
            <InsightMetric icon={<Clock3 size={14} />} label="会话" value={String(totalSessions)} delta="+12" positive hint={`${range} 天内启动`} />
            <InsightMetric icon={<Sparkles size={14} />} label="缓存命中" value={`${cacheRate}%`} delta="+3.1%" positive hint={`${compactNumber(totalCache)} cached tokens`} />
          </div>

          <section className="chart-card">
            <div className="chart-head">
              <div>
                <h3>Token 用量</h3>
                <p>输入与输出按天汇总 · 悬停或点按查看明细</p>
              </div>
              <div className="chart-legend">
                <span><i style={{ background: 'var(--accent)' }} /> 总量</span>
                <span><i style={{ background: 'var(--violet)' }} /> 输出</span>
              </div>
            </div>
            <div className="chart-wrap">
              <svg viewBox={`0 0 ${chart.width} ${chart.height}`} role="img" aria-label="Token 用量趋势">
                <defs>
                  <linearGradient id="usage-area" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.22" />
                    <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
                  </linearGradient>
                </defs>
                {chart.grid.map((line, index) => (
                  <g key={index}>
                    <line
                      x1={chart.pad.left}
                      x2={chart.width - chart.pad.right}
                      y1={line.y}
                      y2={line.y}
                      stroke="var(--line-soft)"
                      strokeDasharray={index === 0 ? '0' : '3 5'}
                    />
                    <text x={chart.pad.left - 8} y={line.y + 3} textAnchor="end" className="chart-axis">
                      {compactNumber(line.value, 0)}
                    </text>
                  </g>
                ))}
                <path d={chart.area} fill="url(#usage-area)" />
                <path d={chart.line} fill="none" stroke="var(--accent)" strokeWidth="1.8" strokeLinejoin="round" />
                <path d={chart.outputLine} fill="none" stroke="var(--violet)" strokeWidth="1.2" strokeDasharray="3 4" opacity="0.8" />
                {data.map((day, index) => {
                  const showLabel = data.length <= 8 || index % labelEvery === 0 || index === data.length - 1
                  return (
                    <g key={day.day}>
                      {showLabel && (
                        <text x={chart.x(index)} y={chart.height - 8} textAnchor="middle" className="chart-axis">
                          {day.day}
                        </text>
                      )}
                      <rect
                        x={chart.x(index) - (chart.innerW / data.length) / 2}
                        y={chart.pad.top}
                        width={chart.innerW / data.length}
                        height={chart.innerH}
                        fill="transparent"
                        onMouseEnter={() => setHover(index)}
                        onMouseLeave={() => setHover(null)}
                        onClick={() => setHover(index)}
                        onPointerDown={() => setHover(index)}
                      />
                    </g>
                  )
                })}
                {hover !== null && (
                  <g>
                    <line
                      x1={activeX}
                      x2={activeX}
                      y1={chart.pad.top}
                      y2={chart.pad.top + chart.innerH}
                      stroke="var(--accent-line)"
                      strokeDasharray="3 3"
                    />
                    <circle cx={activeX} cy={chart.y(data[hover].input + data[hover].output)} r="3" fill="var(--accent)" />
                  </g>
                )}
              </svg>
              {hover !== null && activeDay && (
                <div
                  className="chart-tooltip"
                  style={{
                    left: `${(activeX / chart.width) * 100}%`,
                    top: `${((chart.y(activeDay.input + activeDay.output) + 8) / chart.height) * 100}%`,
                  }}
                >
                  <b>{activeDay.day}</b>
                  <span><i className="in" /> 输入 <em>{compactNumber(activeDay.input)}</em></span>
                  <span><i className="out" /> 输出 <em>{compactNumber(activeDay.output)}</em></span>
                  <span><i className="cache" /> 缓存 <em>{compactNumber(activeDay.cache)}</em></span>
                </div>
              )}
            </div>
          </section>

          <div className="insights-grid">
            <section className="insight-card">
              <div className="insight-card-head">
                <div>
                  <h3>模型分布</h3>
                  <p>按 token 共享额排序</p>
                </div>
                <BarChart3 size={15} className="insight-card-icon" />
              </div>
              <div className="model-breakdown">
                {modelBreakdown.map((entry) => (
                  <div className="breakdown-row" key={entry.model!.id}>
                    <span className="breakdown-dot" style={{ background: entry.model!.id.includes('pro') ? 'var(--violet)' : entry.model!.id.includes('gpt') ? 'var(--info)' : 'var(--accent)' }} />
                    <div className="breakdown-main">
                      <div className="breakdown-top">
                        <b>{entry.model!.name}</b>
                        <span className="mono">{Math.round(entry.share * 100)}%</span>
                      </div>
                      <div className="breakdown-bar">
                        <i style={{ width: `${entry.share * 100}%`, background: entry.model!.id.includes('pro') ? 'var(--violet)' : entry.model!.id.includes('gpt') ? 'var(--info)' : 'var(--accent)' }} />
                      </div>
                      <div className="breakdown-meta mono">
                        <span>{compactNumber(entry.tokens)} tokens</span>
                        <span>{money(entry.cost)}</span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </section>

            <section className="insight-card">
              <div className="insight-card-head">
                <div>
                  <h3>工具调用</h3>
                  <p>按调用次数排序</p>
                </div>
                <Wrench size={15} className="insight-card-icon" />
              </div>
              <div className="tool-usage">
                {toolUsage.map((tool) => (
                  <div className="tool-usage-row" key={tool.name}>
                    <span className="tool-usage-icon" style={{ color: tool.color }}>
                      {tool.name === 'bash' ? <Terminal size={12} /> : tool.name === 'grep' ? <Search size={12} /> : tool.name === 'edit' ? <FilePenLine size={12} /> : tool.name === 'subagent' ? <Bot size={12} /> : <Braces size={12} />}
                    </span>
                    <div className="tool-usage-main">
                      <div className="tool-usage-top">
                        <span>{tool.label}</span>
                        <b className="mono">{tool.count}</b>
                      </div>
                      <div className="tool-usage-bar">
                        <i style={{ width: `${(tool.count / toolUsage[0].count) * 100}%`, background: tool.color }} />
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          </div>

          <section className="insight-card sessions-table-card">
            <div className="insight-card-head">
              <div>
                <h3>会话用量</h3>
                <p>最近活跃的会话 · 成本按 token 估算</p>
              </div>
              <button type="button" className="btn btn-sm" onClick={() => setView('chat')}>
                查看全部
              </button>
            </div>
            <div className="sessions-table">
              <div className="sessions-table-head">
                <span>会话</span>
                <span>项目</span>
                <span>Tokens</span>
                <span>成本</span>
                <span>更新</span>
              </div>
              {topSessions.map((session) => {
                const project = projects.find((entry) => entry.id === session.projectId)
                const tokens = session.tokens.input + session.tokens.output
                return (
                  <button
                    type="button"
                    className="sessions-table-row"
                    key={session.id}
                    onClick={() => {
                      setActiveSession(session.id)
                      setView('chat')
                    }}
                  >
                    <span className="session-cell-title">
                      <span className="dot" style={{ background: session.status === 'waiting' ? 'var(--warning)' : session.status === 'running' ? 'var(--info)' : 'var(--text-4)' }} />
                      {session.title}
                    </span>
                    <span className="mono">{project?.name}</span>
                    <span className="mono">{compactNumber(tokens)}</span>
                    <span className="mono">{money((session.tokens.input / 1_000_000) * 0.14 + (session.tokens.output / 1_000_000) * 0.28)}</span>
                    <span className="mono">{relativeTime(session.updatedAt)}</span>
                  </button>
                )
              })}
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}

function InsightMetric({
  icon,
  label,
  value,
  delta,
  hint,
  positive,
}: {
  icon: React.ReactNode
  label: string
  value: string
  delta: string
  hint: string
  positive?: boolean
}) {
  return (
    <div className="metric-card">
      <div className="metric-top">
        <span className="metric-icon">{icon}</span>
        <span>{label}</span>
        <span className="metric-delta" data-positive={positive}>
          {/^[−-]/.test(delta.trim()) ? <ArrowDownRight size={10} /> : <ArrowUpRight size={10} />}
          {delta}
        </span>
      </div>
      <div className="metric-value mono">{value}</div>
      <div className="metric-hint">{hint}</div>
    </div>
  )
}
