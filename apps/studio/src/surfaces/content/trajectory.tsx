import { useEffect, useRef, useState } from 'react'
import { downloadText } from '@new-harness/client-ui-core/format'
import { listHarnessModels, request } from '@new-harness/client-ui-core/harness-runtime'
import { Action, Empty, Failure, Loading, Section, errorText, useAsync } from './shared'

type Anchor = {
  seq: number
  role: 'user' | 'assistant' | 'tool'
  field: string
  blockType?: string
  toolName?: string
  callId?: string
  isError?: boolean
}
type Part = { start: number; end: number; text: string }
type Segment = Part & { label: string }
type Projection = { sessionId: string; fromSeq: number; toSeq: number | null; sources: Array<Anchor & { parts: Part[] }> }
type Attempt = { provider: string; model: string; outcome: string; usage?: { inputTokens?: number; outputTokens?: number } }
type CompletedSource = Anchor & { status: 'completed'; annotations: Segment[]; attempts: Attempt[] }
type IncompleteSource = Anchor & { status: 'pending' | 'failed'; error?: string; attempts: Attempt[] }
type Annotation = {
  sessionId: string; fromSeq: number; toSeq: number; route: { provider: string; model: string };
  labels: Record<string, string>; sources: Array<CompletedSource | IncompleteSource>
}

const names: Record<string, string> = {
  request: '请求', clarify: '澄清', plan: '计划', inspect: '查看', retrieve: '检索',
  infer: '推断', act: '行动', observe: '观测', verify: '验证', revise: '修正', report: '汇报', other: '其他',
}
const roleNames = { user: '用户', assistant: 'Agent', tool: '工具结果' }
const identity = (source: Anchor) => `${source.seq}:${source.field}`
const caption = (source: Anchor) => [roleNames[source.role], source.blockType === 'reasoning' ? '推理' : undefined, source.toolName].filter(Boolean).join(' · ')

function SourceDetails({ source, selected }: { source: CompletedSource; selected: Segment }) {
  return <div className="sf-feature-evidence">
    <div className="sf-feature-evidence-head">
      <strong>{caption(source)} · #{source.seq}</strong>
      <span className="sf-mono">{source.field} [{selected.start}, {selected.end})</span>
    </div>
    {source.callId === undefined ? null : <p className="sf-meta-text sf-mono">call {source.callId}{source.isError ? ' · 出错' : ''}</p>}
    <div className="sf-feature-original" aria-label="原始消息，高亮所选片段">
      {source.annotations.map((annotation) => annotation === selected
        ? <mark key={annotation.start} data-feature={annotation.label}>{annotation.text}</mark>
        : <span key={annotation.start}>{annotation.text}</span>)}
    </div>
  </div>
}

/** Explicit model-assisted analysis of the selected session's original record. */
export function TrajectoryFeatures({ sessionId }: { sessionId: string }) {
  const path = `?sessionId=${encodeURIComponent(sessionId)}`
  const view = useAsync((signal) => request<Projection>(`/record-views/trajectory-segments${path}`, { signal }))
  const saved = useAsync((signal) => request<{ result: Annotation | null }>(`/record-views/trajectory-annotations${path}`, { signal }))
  const models = useAsync((signal) => listHarnessModels(signal))
  const projection = view.data
  const [from, setFrom] = useState<string>()
  const [to, setTo] = useState<string>()
  const [provider, setProvider] = useState<string>()
  const [model, setModel] = useState<string>()
  const [outcome, setOutcome] = useState<Annotation>()
  const [problem, setProblem] = useState<string>()
  const [running, setRunning] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(true)
  const [filter, setFilter] = useState<string>()
  const [focus, setFocus] = useState<{ source: string; start: number }>()
  const active = useRef<AbortController | undefined>(undefined)
  const evidence = useRef<HTMLDivElement>(null)
  useEffect(() => () => active.current?.abort(), [])
  // 重新打开只读宿主已保存的结果，并恢复它真实的范围和模型，不默默重新发起标注。
  useEffect(() => {
    const result = saved.data?.result
    if (result === undefined || result === null) return
    setOutcome(result)
    setFrom(String(result.fromSeq))
    setTo(String(result.toSeq))
    setProvider(result.route.provider)
    setModel(result.route.model)
    setSettingsOpen(false)
  }, [saved.data])
  const first = from === undefined ? projection?.fromSeq : from === '' ? undefined : Number(from)
  const last = to === undefined ? projection?.toSeq : to === '' ? undefined : Number(to)
  const valid = Number.isSafeInteger(first) && Number.isSafeInteger(last) && first !== undefined && last != null
    && first >= (projection?.fromSeq ?? 0) && last >= first && last <= (projection?.toSeq ?? -1)
  const selectedSources = valid ? projection?.sources.filter((source) => source.seq >= first! && source.seq <= last!) ?? [] : []
  const route = models.data?.selection ?? models.data?.default
  const chosenProvider = provider ?? route?.provider ?? ''
  const chosenModel = model ?? (chosenProvider === route?.provider ? route.model : '')
  const providers = models.data?.providers?.filter((item) => item.configured) ?? []
  const providerModels = providers.find((item) => item.id === chosenProvider)?.models ?? []
  const sameSelection = outcome !== undefined && first === outcome.fromSeq && last === outcome.toSeq
    && chosenProvider === outcome.route.provider && chosenModel === outcome.route.model
  const incomplete = outcome?.sources.filter((source) => source.status !== 'completed') ?? []
  const canRun = !running && !view.loading && view.error === undefined && !saved.loading && saved.error === undefined
    && valid && selectedSources.length > 0 && !(sameSelection && incomplete.length === 0)
    && !models.loading && models.error === undefined && providers.some((entry) => entry.id === chosenProvider) && chosenModel.trim() !== ''

  async function start() {
    if (!canRun || active.current !== undefined) return
    const controller = new AbortController()
    active.current = controller
    setRunning(true)
    setProblem(undefined)
    setFocus(undefined)
    setFilter(undefined)
    try {
      const result = await request<Annotation>(`/record-actions/trajectory-annotate${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fromSeq: first, toSeq: last, provider: chosenProvider, model: chosenModel }),
        signal: controller.signal,
      })
      if (!controller.signal.aborted) {
        setOutcome(result)
        setFrom(String(result.fromSeq))
        setTo(String(result.toSeq))
        setProvider(result.route.provider)
        setModel(result.route.model)
        setSettingsOpen(false)
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setProblem(errorText(error))
        saved.reload()
      }
    } finally {
      if (active.current === controller) {
        active.current = undefined
        setRunning(false)
      }
    }
  }

  function cancel() {
    active.current?.abort()
    setProblem('已取消标注请求。已完成来源保留；已发出的模型调用可能产生用量。')
    saved.reload()
  }
  const features = outcome?.sources.flatMap((source) => source.status === 'completed'
    ? source.annotations.map((segment) => ({ source, segment })) : []) ?? []
  const attempts = outcome?.sources.flatMap((source) => source.attempts) ?? []
  const used = attempts.filter((attempt) => attempt.usage !== undefined)
  const counts = new Map<string, number>()
  for (const { segment } of features) counts.set(segment.label, (counts.get(segment.label) ?? 0) + 1)
  const focused = focus === undefined ? undefined : features.find(({ source, segment }) => identity(source) === focus.source && segment.start === focus.start)
  const choose = (source: Anchor, segment: Segment) => {
    setFocus({ source: identity(source), start: segment.start })
    requestAnimationFrame(() => evidence.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }))
  }

  return <div className="sf-root sf-feature">
    <Section title={outcome === undefined || settingsOpen ? "标注设置" : "标注信息"} actions={<Action icon="refresh" label="刷新原文范围" onClick={view.reload} disabled={running} busy={view.loading} />}>
      <p className="sf-feature-intro">把会话的原始消息按行为切分，查看 Agent 在何处计划、行动、验证和修正。标注由模型生成，点击片段即可回查原文。</p>
      {view.error === undefined ? null : <Failure message={view.error} onRetry={view.reload} retryLabel="重新读取原文" />}
      {saved.loading ? <Loading rows={1} label="正在读取已保存的标注" /> : null}
      {saved.error === undefined ? null : <Failure message={saved.error} onRetry={saved.reload} retryLabel="重新读取标注结果" />}
      {view.error === undefined && projection === undefined && view.loading ? <Loading rows={3} label="正在读取原始消息" /> : null}
      {view.error !== undefined && projection === undefined ? <p className="sf-note">若尚未安装，请在当前 Harness 安装并启用官方插件 <code>@new-harness/trajectory-annotation</code>，再刷新。</p> : null}
      {projection !== undefined && projection.sources.length === 0 ? <Empty icon="trace" title="还没有可标注的消息" detail="在该会话中发送一条消息，再刷新原文范围。读取本身不调用模型。" /> : null}
      {projection !== undefined && projection.sources.length > 0 ? <>
        {outcome === undefined || settingsOpen ? <div className="sf-feature-controls">
          <div className="sf-feature-control-title"><strong>标注范围</strong><span>事件序号 · 含首尾</span></div>
          <div className="sf-feature-range">
            <label>从<input type="number" min={projection.fromSeq} max={projection.toSeq ?? undefined} value={from ?? String(projection.fromSeq)} onChange={(event) => setFrom(event.target.value)} disabled={running} /></label>
            <span aria-hidden="true">—</span>
            <label>到<input type="number" min={projection.fromSeq} max={projection.toSeq ?? undefined} value={to ?? String(projection.toSeq)} onChange={(event) => setTo(event.target.value)} disabled={running} /></label>
            <Action onClick={() => { setFrom(undefined); setTo(undefined) }} disabled={running}>全部</Action>
          </div>
          <p className="sf-meta-text">{valid ? `${selectedSources.length} 个原文来源 · 已完成的来源不会重复调用模型` : '请输入记录中有效的事件区间。'}</p>
          <div className="sf-feature-control-title"><strong>分类模型</strong><Action icon="refresh" label="刷新模型目录" onClick={models.reload} busy={models.loading} disabled={running} /></div>
          {models.error === undefined ? null : <Failure message={models.error} onRetry={models.reload} retryLabel="重新读取模型" />}
          <label className="sf-feature-field">Provider<select value={chosenProvider} disabled={running} onChange={(event) => { setProvider(event.target.value); setModel(undefined) }}>
            <option value="">选择 Provider</option>
            {providers.map((entry) => <option key={entry.id} value={entry.id}>{entry.label ?? entry.id}</option>)}
          </select></label>
          <label className="sf-feature-field">Model<input list="trajectory-models" value={chosenModel} onChange={(event) => setModel(event.target.value)} disabled={running} placeholder="已配置的模型 ID" />
            <datalist id="trajectory-models">{providerModels.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}</datalist>
          </label>
          <p className="sf-note">开始后，选定范围的正文、推理、工具参数与结果会发送给所选模型，产生模型用量。不会修改原始会话。</p>
          <div className="sf-feature-submit">
            <Action tone="primary" busy={running} disabled={!canRun} onClick={() => void start()}>{running ? '正在标注' : sameSelection ? incomplete.length === 0 ? '标注已完成' : '重试未完成来源' : '开始标注'}</Action>
            {running ? <Action onClick={cancel}>取消</Action> : outcome === undefined ? null : <Action onClick={() => {
              setFrom(String(outcome.fromSeq))
              setTo(String(outcome.toSeq))
              setProvider(outcome.route.provider)
              setModel(outcome.route.model)
              setSettingsOpen(false)
            }}>收起设置</Action>}
          </div>
        </div> : <div className="sf-feature-summary">
          <span>{outcome.sources.length - incomplete.length}/{outcome.sources.length} 个来源已完成 · #{outcome.fromSeq}–{outcome.toSeq}</span>
          {incomplete.length > 0 ? <Action tone="primary" busy={running} disabled={!canRun} onClick={() => void start()}>重试未完成来源（{incomplete.length}）</Action> : null}
          {running ? <Action onClick={cancel}>取消</Action> : null}
          <Action onClick={() => setSettingsOpen(true)} disabled={running}>调整标注</Action>
          <Action onClick={saved.reload} busy={saved.loading} disabled={running}>读取已保存结果</Action>
        </div>}
        {running ? <Loading rows={3} label="正在逐个来源进行语义标注" /> : null}
        {problem === undefined ? null : <Failure message={problem} />}
        {outcome === undefined ? <details className="sf-details sf-feature-source-preview"><summary>查看所选原文（{selectedSources.length} 个来源）</summary>
          {selectedSources.map((source) => <details key={identity(source)} className="sf-details"><summary>{caption(source)} · #{source.seq} · {source.field}</summary><div className="sf-feature-original">{source.parts.map((part) => part.text).join('')}</div></details>)}
        </details> : null}
      </> : null}
    </Section>
    {outcome === undefined ? null : <Section title="标注结果" hint={`${features.length} 个片段`}
      actions={<Action onClick={() => downloadText(`trajectory-${outcome.sessionId}-${outcome.fromSeq}-${outcome.toSeq}.json`, JSON.stringify(outcome, null, 2), 'application/json')}>导出 JSON</Action>}>
      <div className="sf-feature-result-meta">
        <p className="sf-meta-text">事件 #{outcome.fromSeq}–{outcome.toSeq} · {outcome.route.provider}/{outcome.route.model}</p>
        <p className="sf-meta-text">{attempts.length} 次模型尝试{used.length === attempts.length && used.length > 0 && used.every((attempt) => attempt.usage?.inputTokens !== undefined && attempt.usage?.outputTokens !== undefined)
          ? ` · ${used.reduce((sum, attempt) => sum + (attempt.usage?.inputTokens ?? 0), 0)} 输入 / ${used.reduce((sum, attempt) => sum + (attempt.usage?.outputTokens ?? 0), 0)} 输出 tokens`
          : ' · 用量报告不完整'}</p>
      </div>
      <div className="sf-feature-strip" aria-label="行为序列概览">
        {features.map(({ source, segment }) => <button key={identity(source) + ':' + segment.start} type="button" data-feature={segment.label}
          title={`#${source.seq} ${names[segment.label] ?? segment.label}`} aria-label={`事件 ${source.seq} ${names[segment.label] ?? segment.label}`}
          onClick={() => { setFilter(undefined); choose(source, segment) }} />)}
      </div>
      <div className="sf-feature-filters" aria-label="按标签筛选">
        <button type="button" aria-pressed={filter === undefined} onClick={() => setFilter(undefined)}>全部 {features.length}</button>
        {[...counts].map(([label, count]) => <button type="button" data-feature={label} key={label} aria-pressed={filter === label} title={outcome.labels[label]} onClick={() => setFilter(filter === label ? undefined : label)}>{names[label] ?? label} {count}</button>)}
      </div>
      {focused === undefined ? null : <div ref={evidence}><SourceDetails source={focused.source} selected={focused.segment} /></div>}
      <div className="sf-feature-timeline">
        {outcome.sources.map((source) => {
          if (source.status !== 'completed') {
            return <article key={identity(source)} className="sf-feature-source">
              <header><strong>{caption(source)}</strong><span>#{source.seq} · {source.field}</span></header>
              {source.status === 'failed' ? <Failure message={source.error ?? '来源标注失败'} /> : <p className="sf-note">尚未标注</p>}
            </article>
          }
          const segments = source.annotations.filter((segment) => filter === undefined || segment.label === filter)
          if (segments.length === 0) return null
          return <article key={identity(source)} className="sf-feature-source">
            <header><strong>{caption(source)}</strong><span>#{source.seq} · {source.field}</span></header>
            {segments.map((segment) => <button type="button" key={segment.start} className="sf-feature-segment" data-feature={segment.label}
              aria-pressed={focused?.segment === segment} onClick={() => choose(source, segment)}>
              <span className="sf-feature-label">{names[segment.label] ?? segment.label}</span>
              <span className="sf-feature-excerpt">{segment.text}</span>
            </button>)}
          </article>
        })}
      </div>
      <p className="sf-note">标签是模型对行为的判断，并不代表原文事实已经验证。结果来自本次选定范围。</p>
    </Section>}
  </div>
}
