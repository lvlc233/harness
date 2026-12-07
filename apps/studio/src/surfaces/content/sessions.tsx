import { useEffect, useMemo, useRef, useState } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import {
  forkHarnessSession,
  listHarnessSessions,
  request,
  type SessionSummary,
} from '@new-harness/client-ui-core/harness-runtime'
import type { SessionStatus } from '@new-harness/client-ui-core/types'
import { relativeTime } from '@new-harness/client-ui-core/format'
import { Icon } from '../../ui/icons'
import { useSurfaces, type SurfaceRenderProps } from '../../runtime/surfaces'
import { Action, Chip, Empty, Failure, Loading, Section, errorText } from './shared'

/** `/api/sessions/search` 的一条命中片段。 */
interface SearchMatch {
  readonly seq: number
  readonly type: 'user' | 'assistant' | 'tool' | 'title'
  readonly snippet: string
}

/** `/api/sessions/search` 的一条结果。 */
interface SearchResult {
  readonly sessionId: string
  readonly title?: string
  readonly matches: readonly SearchMatch[]
  readonly updatedAt?: number
  readonly skippedLines?: number
}

/** 列表里一行：服务端摘要 + store 已有的运行态。 */
interface Row {
  readonly id: string
  readonly title: string
  readonly updatedAt: number
  readonly mode?: string
  readonly plan: boolean
  readonly model?: string
  readonly provider?: string
  readonly status?: SessionStatus
  readonly loadError?: string
  readonly current: boolean
}

const MATCH_LABEL: Record<SearchMatch['type'], string> = {
  user: '你',
  assistant: 'Harness',
  tool: '工具',
  title: '标题',
}

/**
 * 判断一个未知值是否像一条搜索命中：只认 id 与片段，其余字段缺省就不显示。
 * @param value - 原始条目。
 * @returns 收窄后的结果；形状不对时 undefined。
 */
function searchResultOf(value: unknown): SearchResult | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.sessionId !== 'string' || record.sessionId === '') return undefined
  if (!Array.isArray(record.matches)) return undefined
  const matches: SearchMatch[] = []
  for (const entry of record.matches) {
    if (typeof entry !== 'object' || entry === null) continue
    const match = entry as Record<string, unknown>
    if (typeof match.snippet !== 'string') continue
    if (match.type !== 'user' && match.type !== 'assistant' && match.type !== 'tool' && match.type !== 'title') continue
    matches.push({
      seq: typeof match.seq === 'number' ? match.seq : 0,
      type: match.type,
      snippet: match.snippet,
    })
  }
  if (matches.length === 0) return undefined
  return {
    sessionId: record.sessionId,
    matches,
    ...(typeof record.title === 'string' && record.title !== '' ? { title: record.title } : {}),
    ...(typeof record.updatedAt === 'number' ? { updatedAt: record.updatedAt } : {}),
    ...(typeof record.skippedLines === 'number' ? { skippedLines: record.skippedLines } : {}),
  }
}

/**
 * 会话表面：宿主磁盘上的会话目录、服务端全文搜索、以某模式新建与整会话分叉。
 *
 * 列表事实来自 `GET /api/sessions`；运行态、可打开性来自 store 里同一批会话。
 * 打开只走 `store.setActiveSession`（它会先打开会话再读历史），不在本地假装切换。
 */
export function SessionsSurface({ close }: SurfaceRenderProps) {
  const surfaces = useSurfaces()
  const sessions = useUIStore((state) => state.sessions)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const modes = useUIStore((state) => state.modes)
  const modesError = useUIStore((state) => state.modesError)
  const sessionsError = useUIStore((state) => state.sessionsError)

  const [summaries, setSummaries] = useState<readonly SessionSummary[]>()
  const [listError, setListError] = useState<string>()
  const [listLoading, setListLoading] = useState(true)
  const [reloadToken, setReloadToken] = useState(0)
  const [query, setQuery] = useState('')
  const [createMode, setCreateMode] = useState('')
  const [busy, setBusy] = useState<string>()
  const [notice, setNotice] = useState<{ tone: 'info' | 'warning' | 'error'; text: string }>()

  const [search, setSearch] = useState<{
    status: 'idle' | 'loading' | 'done' | 'error'
    results: readonly SearchResult[]
    error?: string
  }>({ status: 'idle', results: [] })

  const searchController = useRef<AbortController | undefined>(undefined)

  useEffect(() => {
    const controller = new AbortController()
    setListLoading(true)
    void listHarnessSessions('local', { signal: controller.signal }).then(
      (rows) => {
        if (controller.signal.aborted) return
        setSummaries(rows)
        setListError(undefined)
        setListLoading(false)
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        setListError(errorText(error))
        setListLoading(false)
      },
    )
    return () => controller.abort()
  }, [reloadToken])

  const needle = query.trim().toLowerCase()

  useEffect(() => {
    searchController.current?.abort()
    if (query.trim().length < 2) {
      setSearch({ status: 'idle', results: [] })
      return
    }
    const controller = new AbortController()
    searchController.current = controller
    setSearch({ status: 'loading', results: [] })
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ q: query.trim(), limit: '20' })
      void request<{ results?: unknown }>(`/sessions/search?${params.toString()}`, { signal: controller.signal }).then(
        (body) => {
          if (controller.signal.aborted) return
          if (!Array.isArray(body.results)) {
            setSearch({ status: 'error', results: [], error: '本地 Harness 服务没有返回搜索结果列表。' })
            return
          }
          const results = body.results
            .map(searchResultOf)
            .filter((entry): entry is SearchResult => entry !== undefined)
          setSearch({ status: 'done', results })
        },
        (error: unknown) => {
          if (controller.signal.aborted) return
          setSearch({ status: 'error', results: [], error: errorText(error) })
        },
      )
    }, 260)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [query])

  const rows = useMemo<Row[]>(() => {
    const byId = new Map(sessions.map((session) => [session.id, session]))
    if (summaries === undefined) {
      return sessions
        .map((session) => ({
          id: session.id,
          title: session.title,
          updatedAt: session.updatedAt,
          ...(session.mode === undefined ? {} : { mode: session.mode }),
          plan: session.planning === true,
          ...(session.model === '' ? {} : { model: session.model }),
          status: session.status,
          ...(session.loadError === undefined ? {} : { loadError: session.loadError }),
          current: session.id === activeSessionId,
        }))
        .filter((row) => needle === '' || row.title.toLowerCase().includes(needle) || row.id.toLowerCase().includes(needle) || (row.mode ?? '').toLowerCase().includes(needle))
    }
    return summaries
      .map((summary) => {
        const local = byId.get(summary.id)
        return {
          id: summary.id,
          title: summary.title,
          updatedAt: summary.updatedAt,
          ...(summary.mode === undefined ? {} : { mode: summary.mode }),
          plan: summary.plan === true,
          ...(summary.selection === undefined ? {} : { model: summary.selection.model, provider: summary.selection.provider }),
          ...(local === undefined ? {} : { status: local.status }),
          ...(local?.loadError === undefined ? {} : { loadError: local.loadError }),
          current: summary.id === activeSessionId,
        }
      })
      .filter((row) => needle === '' || row.title.toLowerCase().includes(needle) || row.id.toLowerCase().includes(needle) || (row.mode ?? '').toLowerCase().includes(needle))
  }, [summaries, sessions, activeSessionId, needle])

  const openSession = (id: string) => {
    const target = useUIStore.getState().sessions.find((session) => session.id === id)
    if (target === undefined) {
      setNotice({ tone: 'warning', text: `会话 ${id} 还没有出现在工作台的会话列表里，无法打开。` })
      return
    }
    setNotice(undefined)
    useUIStore.getState().setActiveSession(id)
    close()
  }

  const createSession = () => {
    const store = useUIStore.getState()
    if (store.projects.length === 0) {
      setNotice({ tone: 'warning', text: '宿主还没有报告工作区，无法新建会话。' })
      return
    }
    store.createSession(undefined, createMode === '' ? undefined : createMode)
    window.dispatchEvent(new CustomEvent('studio:focus-composer'))
    close()
  }

  const forkSession = async (row: Row) => {
    setBusy(`fork:${row.id}`)
    setNotice(undefined)
    try {
      const forked = await forkHarnessSession(row.id)
      await useUIStore.getState().connectHarness()
      setReloadToken((value) => value + 1)
      const present = useUIStore.getState().sessions.some((session) => session.id === forked.sessionId)
      if (present) {
        useUIStore.getState().setActiveSession(forked.sessionId)
        close()
        return
      }
      setNotice({
        tone: 'warning',
        text: `服务端已把 ${row.title} 分叉为 ${forked.sessionId}，但它还没有出现在会话列表里。`,
      })
    } catch (error) {
      setNotice({ tone: 'error', text: `分叉失败：${errorText(error)}` })
    } finally {
      setBusy(undefined)
    }
  }

  const statusChip = (row: Row) => {
    if (row.loadError !== undefined) return <Chip tone="danger" title={row.loadError}>打不开</Chip>
    if (row.status === 'running') return <Chip tone="accent">运行中</Chip>
    if (row.status === 'waiting') return <Chip tone="warning">等待回应</Chip>
    if (row.status === 'error') return <Chip tone="danger">出错</Chip>
    return null
  }

  const rowList = (list: readonly Row[]) => (
    <div className="sf-card">
      {list.map((row) => (
        <div className="sf-row" key={row.id} data-current={row.current}>
          <button type="button" className="sf-row-hit" onClick={() => openSession(row.id)}>
            <span className="sf-row-body">
              <span className="sf-row-title">{row.title === '' ? '未命名会话' : row.title}</span>
              <span className="sf-row-meta">
                {row.mode === undefined ? <Chip tone="warning">模式未记录</Chip> : <Chip>{row.mode}</Chip>}
                {row.plan ? <Chip tone="accent">计划</Chip> : null}
                {row.model === undefined ? null : <span className="sf-meta-text">{row.model}</span>}
                <span className="sf-meta-text">{relativeTime(row.updatedAt)}</span>
              </span>
              {row.loadError === undefined ? null : <span className="sf-row-error">{row.loadError}</span>}
            </span>
            {statusChip(row)}
          </button>
          <div className="sf-row-actions">
            {row.current ? <span className="sf-current" title="当前会话">当前</span> : null}
            <Action
              icon="branch"
              label={`分叉 ${row.title === '' ? row.id : row.title}`}
              title="整会话分叉（到最后一轮结束处）"
              busy={busy === `fork:${row.id}`}
              onClick={() => void forkSession(row)}
            />
          </div>
        </div>
      ))}
    </div>
  )

  return (
    <div className="sf-root">
      <div className="sf-toolbar">
        <label className="sf-search">
          <Icon name="search" size={15} />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="筛选标题与模式，或搜索全部历史"
            aria-label="筛选或搜索会话"
            spellCheck={false}
            autoFocus
          />
          {query === '' ? null : (
            <button type="button" className="sf-search-clear" onClick={() => setQuery('')} aria-label="清除搜索">
              <Icon name="close" size={13} />
            </button>
          )}
        </label>
        <Action icon="refresh" label="刷新会话列表" busy={listLoading} onClick={() => setReloadToken((value) => value + 1)} />
        <Action
          icon="trash"
          tone="danger"
          label="清空全部会话"
          onClick={() => surfaces.open('clear-sessions')}
        />
      </div>

      <div className="sf-create">
        <label className="sf-select-label">
          <span>新模式</span>
          <select
            className="sf-select"
            value={createMode}
            onChange={(event) => setCreateMode(event.target.value)}
            aria-label="新建会话使用的模式"
            disabled={modes.length === 0}
          >
            <option value="">服务端默认</option>
            {modes.map((mode) => (
              <option key={mode.id} value={mode.id}>{mode.id}</option>
            ))}
          </select>
        </label>
        {modes.length === 0 ? (
          <span className="sf-note">{modesError === undefined ? '模式列表还没有读到。' : `模式列表读取失败：${modesError}`}</span>
        ) : null}
        <Action tone="primary" icon="plus" onClick={createSession}>新建会话</Action>
      </div>

      {notice === undefined ? null : (
        <p className="sf-note" data-tone={notice.tone} role="status">{notice.text}</p>
      )}

      {listError === undefined ? null : (
        <Failure message={listError} onRetry={() => setReloadToken((value) => value + 1)} />
      )}
      {sessionsError === undefined ? null : (
        <p className="sf-note" data-tone="warning">上次连接时读取会话列表失败：{sessionsError}</p>
      )}

      {query.trim().length >= 2 ? (
        <Section
          title="全文匹配"
          hint={search.status === 'loading' ? '正在搜索…' : `${search.results.length} 个会话`}
        >
          {search.status === 'error' && search.error !== undefined ? <Failure message={search.error} /> : null}
          {search.status === 'loading' ? <Loading rows={2} label="正在搜索会话历史" /> : null}
          {search.status === 'done' && search.results.length === 0 ? (
            <Empty icon="search" title="没有匹配的片段" detail="搜索在宿主保存的全部会话里查找；换一个词再试。" />
          ) : null}
          {search.results.length === 0 ? null : (
            <div className="sf-card">
              {search.results.map((result) => (
                <button
                  type="button"
                  className="sf-row sf-row-hit"
                  key={result.sessionId}
                  onClick={() => openSession(result.sessionId)}
                >
                  <span className="sf-row-body">
                    <span className="sf-row-title">
                      {result.title ?? result.sessionId}
                      {result.updatedAt === undefined ? null : (
                        <span className="sf-meta-text"> · {relativeTime(result.updatedAt)}</span>
                      )}
                    </span>
                    <span className="sf-matches">
                      {result.matches.slice(0, 5).map((match) => (
                        <span className="sf-match" key={`${match.seq}:${match.type}:${match.snippet.slice(0, 12)}`}>
                          <span className="sf-match-kind">{MATCH_LABEL[match.type]}</span>
                          <span className="sf-match-text">{match.snippet}</span>
                        </span>
                      ))}
                      {result.matches.length > 5 ? (
                        <span className="sf-meta-text">还有 {result.matches.length - 5} 段未显示</span>
                      ) : null}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </Section>
      ) : null}

      <Section
        title="会话"
        hint={listError !== undefined ? '读取失败' : listLoading && summaries === undefined ? '正在读取…' : `${rows.length} 个`}
      >
        {listLoading && summaries === undefined ? (
          <Loading rows={4} label="正在读取会话列表" />
        ) : listError !== undefined ? null : rows.length === 0 ? (
          <Empty
            icon="sessions"
            title={needle === '' ? '还没有保存的会话' : '没有匹配的会话'}
            detail={needle === '' ? '第一条消息会创建会话；宿主磁盘上的会话都会列在这里。' : '换一个标题片段或模式名。'}
          />
        ) : (
          rowList(rows)
        )}
      </Section>

      <p className="sf-footnote">
        会话由宿主持久化：这里没有改名或置顶；右上角的清空会删除这台 home 下的全部会话记录。
      </p>
    </div>
  )
}
