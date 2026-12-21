import { useEffect, useState } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { forkHarnessSession, request } from '@new-harness/client-ui-core/harness-runtime'
import { useSessionRows, type SessionRowData } from '../../runtime/session-rows'
import { SessionRow } from '../../ui/SessionRow'
import { Icon } from '../../ui/icons'
import type { SurfaceRenderProps } from '../../runtime/surfaces'
import { Action, Empty, Failure, Loading, Section, errorText } from './shared'

/** `/api/sessions/search` 的一条命中片段。 */
interface SearchMatch {
  readonly seq: number
  readonly type: 'user' | 'assistant' | 'tool' | 'title'
  readonly snippet: string
}

/** `/api/sessions/search` 的一条结果。 */
interface SearchResult {
  readonly sessionId: string
  readonly matches: readonly SearchMatch[]
  readonly skippedLines?: number
  readonly error?: string
}

const MATCH_LABEL: Record<SearchMatch['type'], string> = {
  user: '你',
  assistant: 'Harness',
  tool: '工具',
  title: '标题',
}

/** 搜索只提供命中片段与读取诊断，标题、打开与删除都跟随目录。 */
export function SessionsSurface({ close }: SurfaceRenderProps) {
  const sessions = useSessionRows()
  const sessionsError = useUIStore((state) => state.sessionsError)
  const refreshSessions = useUIStore((state) => state.refreshSessions)
  const [listLoading, setListLoading] = useState(true)
  const [reloadToken, setReloadToken] = useState(0)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState<string>()
  const [notice, setNotice] = useState<{ tone: 'info' | 'warning' | 'error'; text: string }>()

  const [search, setSearch] = useState<{
    status: 'idle' | 'loading' | 'done' | 'error'
    results: readonly SearchResult[]
    error?: string
  }>({ status: 'idle', results: [] })

  useEffect(() => {
    setListLoading(true)
    void refreshSessions().then(() => setListLoading(false))
  }, [refreshSessions, reloadToken])

  const needle = query.trim().toLowerCase()

  useEffect(() => {
    if (query.trim().length < 2) {
      setSearch({ status: 'idle', results: [] })
      return
    }
    const controller = new AbortController()
    setSearch({ status: 'loading', results: [] })
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ q: query.trim() })
      void request<{ results: SearchResult[] }>(`/sessions/search?${params.toString()}`, { signal: controller.signal }).then(
        (body) => {
          if (controller.signal.aborted) return
          if (!Array.isArray(body.results)) {
            setSearch({ status: 'error', results: [], error: '本地 Harness 服务没有返回搜索结果列表。' })
            return
          }
          setSearch({ status: 'done', results: body.results })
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
  }, [query, reloadToken])

  const rows = sessions.flatMap((row) => {
    const hit = search.results.find((result) => result.sessionId === row.id)
    const matched = row.title.toLowerCase().includes(needle) || row.id.toLowerCase().includes(needle)
    return matched || hit !== undefined ? [{ row, hit }] : []
  })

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

  const forkSession = async (row: SessionRowData) => {
    setBusy(`fork:${row.id}`)
    setNotice(undefined)
    try {
      const forked = await forkHarnessSession(row.id)
      await refreshSessions()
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

  return (
    <div className="sf-root">
      <div className="sf-toolbar">
        <label className="sf-search">
          <Icon name="search" size={15} />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索标题、会话 ID 或正文"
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
        <Action tone="primary" icon="plus" onClick={createSession}>新建会话</Action>
      </div>

      {notice === undefined ? null : (
        <p className="sf-note" data-tone={notice.tone} role="status">{notice.text}</p>
      )}

      {sessionsError !== undefined && <Failure message={sessionsError} />}
      {search.error !== undefined && <Failure message={search.error} />}

      <Section
        title="会话"
        hint={search.status === 'loading' ? '正在搜索…' : sessionsError === undefined ? `${rows.length} 个` : '刷新失败'}
      >
        {rows.length > 0 ? (
          <div className="sf-card">
            {rows.map(({ row, hit }) => (
              <SessionRow
                key={row.id}
                row={row}
                onOpen={close}
                actions={(
                  <Action
                    icon="branch"
                    label={`分叉 ${row.title}`}
                    title="整会话分叉（到最后一轮结束处）"
                    busy={busy === `fork:${row.id}`}
                    onClick={() => void forkSession(row)}
                  />
                )}
              >
                {hit !== undefined && (
                  <span className="sf-matches">
                    {hit.matches.filter((match) => match.type !== 'title').map((match) => (
                      <span className="sf-match" key={match.seq}>
                        <span className="sf-match-kind">{MATCH_LABEL[match.type]}</span>
                        <span className="sf-match-text">{match.snippet}</span>
                      </span>
                    ))}
                    {hit.error !== undefined && <span className="sf-row-error">搜索失败：{hit.error}</span>}
                    {hit.skippedLines !== undefined && <span className="sf-row-error">搜索跳过了 {hit.skippedLines} 行损坏的记录。</span>}
                  </span>
                )}
              </SessionRow>
            ))}
          </div>
        ) : listLoading || search.status === 'loading' ? (
          <Loading rows={4} label="正在读取会话" />
        ) : sessionsError === undefined && search.error === undefined && (
          <Empty
            icon="sessions"
            title={needle === '' ? '还没有保存的会话' : '没有匹配的会话'}
            detail={needle === '' ? '发出第一条消息即可开始。' : '可按标题或会话 ID 筛选，输入两个字起搜索正文。'}
          />
        )}
      </Section>
    </div>
  )
}
