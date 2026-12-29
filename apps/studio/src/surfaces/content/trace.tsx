import { useEffect, useState } from 'react'
import { readHarnessTrace, type HarnessTracePayload, type HarnessTraceSpan } from '@new-harness/client-ui-core/harness-runtime'
import { clockTime, formatDurationMs } from '@new-harness/client-ui-core/format'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { TrajectoryFeatures } from './trajectory'
import { Icon } from '../../ui/icons'
import type { SurfaceRenderProps } from '../../runtime/surfaces'
import { Action, Chip, Dot, Empty, Failure, Loading, Section, SessionScopeNote, useAsync, type Tone } from './shared'

/** span 状态到色调。 */
const STATUS_TONE: Record<HarnessTraceSpan['status'], Tone> = {
  running: 'accent',
  ok: 'success',
  error: 'danger',
  cancelled: 'neutral',
}

/** span 状态的中文标签。 */
const STATUS_LABEL: Record<HarnessTraceSpan['status'], string> = {
  running: '进行中',
  ok: '正常',
  error: '出错',
  cancelled: '已取消',
}

/** 轮次结局的中文标签。 */
const OUTCOME_LABEL: Record<'completed' | 'failed' | 'cancelled', string> = {
  completed: '正常结束',
  failed: '失败',
  cancelled: '取消',
}

/**
 * 一条 span 行的属性表与开关。
 * @param props - span。
 * @returns 可展开的属性行。
 */
function SpanAttributes({ span }: { span: HarnessTraceSpan }) {
  const entries = Object.entries(span.attributes)
  if (entries.length === 0) return null
  return (
    <details className="sf-details sf-span-attrs">
      <summary>
        <Icon name="chevron-right" size={11} />
        属性（{entries.length}）
      </summary>
      <dl className="sf-kv">
        {entries.map(([key, value]) => (
          <div className="sf-kv-row" key={key}>
            <dt className="sf-mono">{key}</dt>
            <dd className={typeof value === 'string' && /^[\d.]/.test(value) ? 'sf-mono' : undefined}>
              {String(value)}
            </dd>
          </div>
        ))}
      </dl>
    </details>
  )
}

/**
 * 轨迹表面：服务端 `GET /api/trace` 的 turn → step → model/tool span 树。
 *
 * 空轨迹（还没有落盘轮次）与读取失败（例如 404）是两种状态，分开显示。
 * 耗时用服务端记录的 `durationMs`；未闭合 span 的耗时是参考值，不在这里重算。
 */
export function TraceSurface(_props: SurfaceRenderProps) {
  const selected = useUIStore((state) => state.activeSessionId)
  return <SessionTrace key={selected} sessionId={selected || undefined} />
}

function SessionTrace({ sessionId }: { sessionId?: string }) {
  const [tab, setTab] = useState<'execution' | 'features'>('execution')
  const [visited, setVisited] = useState(false)
  const state = useAsync<HarnessTracePayload>((signal) => readHarnessTrace(sessionId, signal))
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())

  useEffect(() => {
    if (state.data === undefined) return
    setExpanded((previous) => {
      if (previous.size > 0) return previous
      return new Set(state.data?.trace.map((turn) => turn.id) ?? [])
    })
  }, [state.data])

  const toggle = (id: string): void => {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const payload = state.data
  const turns = payload?.trace ?? []
  const totalDuration = turns.reduce((sum, turn) => sum + turn.durationMs, 0)

  return (
    <div className="sf-root">
      <div className="sf-feature-tabs" role="group" aria-label="轨迹视图">
        <button type="button" aria-pressed={tab === 'execution'} onClick={() => setTab('execution')}>执行轨迹</button>
        <button type="button" aria-pressed={tab === 'features'} onClick={() => { setTab('features'); setVisited(true) }}>行为特征</button>
      </div>
      <div hidden={tab !== 'execution'} className="sf-root">
      <Section
        title="执行轨迹"
        hint={payload === undefined ? undefined : `${turns.length} 轮 · ${formatDurationMs(totalDuration)}`}
        actions={<Action icon="refresh" label="刷新轨迹" busy={state.loading} onClick={state.reload} />}
      >
        <SessionScopeNote hostSessionId={payload?.sessionId} />
        {state.error === undefined ? null : (
          <Failure message={state.error} onRetry={state.reload} retryLabel="重新读取轨迹" />
        )}
        {state.loading && payload === undefined ? <Loading rows={4} label="正在读取轨迹" /> : null}
        {payload !== undefined && turns.length === 0 ? (
          <Empty
            icon="trace"
            title="这个会话还没有可读的轨迹"
            detail="宿主报告了一个空的 trace：会话还没有落盘的轮次，或日志里没有 turn 记录。发出第一条消息后再看。"
          />
        ) : null}
        {turns.length === 0 ? null : (
          <div className="sf-trace">
            {turns.map((turn) => {
              const open = expanded.has(turn.id)
              return (
                <div className="sf-turn" key={turn.id}>
                  <button type="button" className="sf-turn-head" onClick={() => toggle(turn.id)} aria-expanded={open}>
                    <Icon name={open ? 'chevron-down' : 'chevron-right'} size={13} />
                    <span className="sf-turn-title">第 {turn.turn} 轮</span>
                    <Dot tone={STATUS_TONE[turn.status]} pulse={turn.status === 'running'} />
                    {turn.outcome === undefined ? (
                      <span className="sf-meta-text">{STATUS_LABEL[turn.status]}</span>
                    ) : (
                      <Chip tone={turn.outcome === 'completed' ? 'success' : turn.outcome === 'failed' ? 'danger' : 'neutral'}>
                        {OUTCOME_LABEL[turn.outcome]}
                      </Chip>
                    )}
                    <span className="sf-meta-text">{formatDurationMs(turn.durationMs)}</span>
                    <span className="sf-turn-tail">
                      <span className="sf-turn-counts">{turn.modelCalls} 次模型 · {turn.toolCount} 次工具</span>
                      <span className="sf-meta-text sf-turn-time">{clockTime(turn.startAt)}</span>
                    </span>
                  </button>
                  {open ? (
                    <div className="sf-turn-body">
                      <ol className="sf-steps">
                        {turn.steps.map((step) => (
                          <li className="sf-step" key={step.id}>
                            <div className="sf-step-head">
                              <span className="sf-step-title">step {step.step}</span>
                              <Dot tone={STATUS_TONE[step.status]} pulse={step.status === 'running'} />
                              <span className="sf-meta-text">{formatDurationMs(step.durationMs)}</span>
                              <span className="sf-meta-text">
                                {step.models.length} 次模型 · {step.tools.length} 次工具
                              </span>
                            </div>
                            {step.models.length === 0 && step.tools.length === 0 ? (
                              <p className="sf-meta-text">这一步没有模型或工具 span。</p>
                            ) : (
                              <div className="sf-spans">
                                {step.models.map((span) => (
                                  <div className="sf-span" key={span.id}>
                                    <div className="sf-span-head">
                                      <Icon name="usage" size={13} />
                                      <span className="sf-span-name" title={span.name}>{span.name}</span>
                                      <Dot tone={STATUS_TONE[span.status]} pulse={span.status === 'running'} />
                                      <span className="sf-meta-text">{formatDurationMs(span.durationMs)}</span>
                                    </div>
                                    <SpanAttributes span={span} />
                                  </div>
                                ))}
                                {step.tools.map((span) => (
                                  <div className="sf-span" key={span.id}>
                                    <div className="sf-span-head">
                                      <Icon name="tool" size={13} />
                                      <span className="sf-span-name" title={span.name}>{span.name}</span>
                                      <Dot tone={STATUS_TONE[span.status]} pulse={span.status === 'running'} />
                                      <span className="sf-meta-text">{formatDurationMs(span.durationMs)}</span>
                                    </div>
                                    {span.callId === undefined ? null : (
                                      <span className="sf-span-call">{span.callId}</span>
                                    )}
                                    <SpanAttributes span={span} />
                                  </div>
                                ))}
                              </div>
                            )}
                          </li>
                        ))}
                      </ol>
                      {turn.steps.length === 0 ? <p className="sf-meta-text">这一轮没有 step 记录。</p> : null}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </Section>
      <p className="sf-footnote">
        轨迹来自服务端从落盘事件折叠出的 span 树；未闭合的 span 状态是进行中，耗时是服务端记录的参考值。
      </p>
      </div>
      {visited ? <div hidden={tab !== 'features'}>
        {sessionId ?? payload?.sessionId ? <TrajectoryFeatures key={sessionId ?? payload?.sessionId} sessionId={(sessionId ?? payload?.sessionId)!} />
          : <Empty icon="trace" title="先打开一个会话" detail="在会话中记录消息后，可以查看行为特征。" />}
      </div> : null}
    </div>
  )
}
