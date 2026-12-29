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
  readonly status?: SessionStatus
  readonly loadError?: string
  readonly current: boolean
  readonly pinned: boolean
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
  const sessionsError = useUIStore((state) => state.sessionsError)

  const [summaries, setSummaries] = useState<readonly SessionSummary[]>()
  const [listError, setListError] = useState<string>()
  const [listLoading, setListLoading] = useState(true)
  const [reloadToken, setReloadToken] = useState(0)
  const [query, setQuery] = useState('')
  const [managing, setManaging] = useState(false)
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [confirm, setConfirm] = useState<readonly string[]>()
  const [renaming, setRenaming] = useState<{ id: string; title: string }>()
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
          status: session.status,
          ...(session.loadError === undefined ? {} : { loadError: session.loadError }),
          current: session.id === activeSessionId,
          pinned: session.pinned,
        }))
        .filter((row) => needle === '' || row.title.toLowerCase().includes(needle) || row.id.toLowerCase().includes(needle))
    }
    return summaries
      .map((summary) => {
        const local = byId.get(summary.id)
        return {
          id: summary.id,
          title: summary.title,
          updatedAt: summary.updatedAt,
          ...(local === undefined ? {} : { status: local.status }),
          ...(local?.loadError === undefined ? {} : { loadError: local.loadError }),
          current: summary.id === activeSessionId,
          pinned: summary.pinned,
        }
      })
      .filter((row) => needle === '' || row.title.toLowerCase().includes(needle) || row.id.toLowerCase().includes(needle))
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
    store.createSession()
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

  const allIds = summaries?.map((row) => row.id) ?? []
  const anyRunning = sessions.some((row) => row.status === 'running' || row.status === 'waiting')
  const requestDelete = (ids: readonly string[]) => {
    if (ids.length === 0 || anyRunning || busy !== undefined) return
    setNotice(undefined)
    setConfirm([...ids])
  }
  const performDelete = async () => {
    if (confirm === undefined || busy !== undefined || anyRunning) return
    setBusy('delete')
    try {
      const result = await useUIStore.getState().deleteSessions(confirm)
      const deleted = new Set(result.deleted)
      setSummaries((previous) => previous?.filter((row) => !deleted.has(row.id)))
      setSelected((previous) => new Set([...previous].filter((id) => !deleted.has(id))))
      setSearch({ status: 'idle', results: [] })
      setConfirm(undefined)
      setNotice({
        tone: result.failures.length > 0 ? 'error' : 'info',
        text: `已删除 ${result.deleted.length} 个会话。${result.failures.length === 0 ? '' : ' 未完成：' + result.failures.map((item) => item.id + '：' + item.error).join('；')}`,
      })
      setReloadToken((value) => value + 1)
    } catch (error) {
      setNotice({ tone: 'error', text: `删除请求失败：${errorText(error)}。刷新目录确认实际结果后再试。` })
    } finally {
      setBusy(undefined)
    }
  }
  const changeMetadata = async (row: Row, title?: string) => {
    setBusy('metadata:' + row.id)
    setNotice(undefined)
    try {
      if (title !== undefined) await useUIStore.getState().renameSession(row.id, title)
      else await useUIStore.getState().togglePin(row.id)
      setRenaming(undefined)
      setReloadToken((value) => value + 1)
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) })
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
      {[...list].sort((a, b) => Number(b.pinned) - Number(a.pinned)).map((row) => (
        <div className="sf-row" key={row.id} data-current={row.current}>
          {managing ? <input type="checkbox" aria-label={`选择 ${row.title}（${row.id}）`} checked={selected.has(row.id)}
            disabled={busy !== undefined || confirm !== undefined}
            onChange={(event) => setSelected((previous) => {
              const next = new Set(previous)
              if (event.target.checked) next.add(row.id)
              else next.delete(row.id)
              return next
            })} /> : null}
          <button type="button" className="sf-row-hit" disabled={busy !== undefined || confirm !== undefined} onClick={() => {
            if (!managing) openSession(row.id)
            else setSelected((previous) => {
              const next = new Set(previous)
              if (next.has(row.id)) next.delete(row.id)
              else next.add(row.id)
              return next
            })
          }}>
            <span className="sf-row-body">
              <span className="sf-row-title">{row.title === '' ? '未命名会话' : row.title}</span>
              <span className="sf-row-meta">
                <span className="sf-meta-text">{relativeTime(row.updatedAt)}</span>
              </span>
              {row.loadError === undefined ? null : <span className="sf-row-error">{row.loadError}</span>}
            </span>
            {statusChip(row)}
          </button>
          <div className="sf-row-actions">
            {row.current ? <span className="sf-current" title="当前会话">当前</span> : null}
            {row.pinned ? <Chip>置顶</Chip> : null}
            {managing ? <>
              <Action disabled={busy !== undefined || confirm !== undefined} label={`重命名 ${row.title}`} onClick={() => setRenaming({ id: row.id, title: row.title })}>改名</Action>
              <Action disabled={busy !== undefined || confirm !== undefined} onClick={() => void changeMetadata(row)}>{row.pinned ? '取消置顶' : '置顶'}</Action>
              <Action disabled={anyRunning || busy !== undefined || confirm !== undefined} tone="danger" label={`删除 ${row.title}`} onClick={() => requestDelete([row.id])}>删除</Action>
            </> : <Action
              icon="branch"
              label={`分叉 ${row.title === '' ? row.id : row.title}`}
              title="整会话分叉（到最后一轮结束处）"
              busy={busy === `fork:${row.id}`}
              onClick={() => void forkSession(row)}
            />}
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
            placeholder="筛选标题，或搜索全部历史"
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
      </div>

      <div className="sf-create">
        <span className="sf-note">第一句话会决定怎么开始。</span>
        <Action tone="primary" icon="plus" disabled={busy !== undefined || confirm !== undefined} onClick={createSession}>新建会话</Action>
        <Action disabled={busy !== undefined || confirm !== undefined} onClick={() => {
          setManaging(!managing)
          setSelected(new Set())
          setRenaming(undefined)
        }}>{managing ? '完成管理' : '管理会话'}</Action>
      </div>
      {!managing ? null : <div className="sf-card sf-form" style={{ padding: 12 }}>
        <div className="sf-toolbar" role="group" aria-label="批量管理">
          <Action disabled={rows.length === 0 || confirm !== undefined || busy !== undefined} onClick={() => setSelected((previous) => new Set([...previous, ...rows.map((row) => row.id)]))}>选择筛选结果</Action>
          <Action disabled={confirm !== undefined || busy !== undefined} onClick={() => setSelected(new Set())}>取消选择</Action>
          <span className="sf-meta-text" aria-live="polite">已选 {selected.size} 个</span>
          <Action tone="danger" disabled={selected.size === 0 || anyRunning || busy !== undefined || confirm !== undefined} onClick={() => requestDelete([...selected])}>删除所选</Action>
          <Action tone="danger" disabled={allIds.length === 0 || listLoading || listError !== undefined || anyRunning || busy !== undefined || confirm !== undefined} onClick={() => requestDelete(allIds)}>清空全部（{allIds.length}）</Action>
        </div>
        {anyRunning ? <p className="sf-note" data-tone="warning">执行中的会话结束或停止后才能删除。</p> : null}
        {confirm === undefined ? null : <div role="group" aria-label="删除会话确认">
          <p className="sf-note" data-tone="warning">将永久删除以下 {confirm.length} 个会话，不可恢复：</p>
          <ul>{confirm.map((id) => <li key={id}>{summaries?.find((row) => row.id === id)?.title ?? id}</li>)}</ul>
          <Action disabled={busy !== undefined} onClick={() => setConfirm(undefined)}>保留会话</Action>
          <Action tone="danger" busy={busy === 'delete'} disabled={anyRunning || busy !== undefined} onClick={() => void performDelete()}>确认删除 {confirm.length} 个会话</Action>
        </div>}
        {renaming === undefined ? null : <form onSubmit={(event) => {
          event.preventDefault()
          const row = rows.find((item) => item.id === renaming.id)
          if (row !== undefined) void changeMetadata(row, renaming.title)
        }}>
          <label className="sf-field"><span>会话名称</span><input className="sf-input" autoFocus value={renaming.title} onChange={(event) => setRenaming({ ...renaming, title: event.target.value })} /></label>
          <button type="submit" className="sf-action" disabled={!renaming.title.trim() || busy !== undefined}>保存</button>
          <Action disabled={busy !== undefined} onClick={() => setRenaming(undefined)}>取消</Action>
        </form>}
      </div>}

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
        会话由宿主持久化：这里没有改名或置顶；要清空全部会话，在对话里说一句“清空会话”。
      </p>
    </div>
  )
}
