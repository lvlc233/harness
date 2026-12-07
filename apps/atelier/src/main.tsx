import '@fontsource-variable/inter'
import '@fontsource/jetbrains-mono/400.css'
import '@fontsource/jetbrains-mono/500.css'
import React, { useEffect, useRef, useState, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import './styles/tokens.css'
import './styles.css'

/** 一条时间线消息。 */
interface Message {
  readonly id: number
  readonly role: 'user' | 'assistant' | 'note' | 'action'
  readonly text: string
  readonly title?: string
}

/** 会话摘要。 */
interface SessionRow {
  readonly id: string
  readonly title?: string
  readonly updatedAt?: number
}

/** 当前方式。 */
interface Profile {
  readonly id: string
  readonly title?: string
  readonly description?: string
  readonly organization?: string
  readonly planning?: boolean
}

/** 插件投影组件。 */
type SurfaceComponent = ComponentType<{
  readonly state?: Record<string, unknown>
  readonly params: Record<string, unknown>
  readonly invoke: (actionId: string, args: Record<string, unknown>) => Promise<void>
}>

/** 当前打开的插件表面。 */
interface OpenSurface {
  readonly title: string
  readonly component: SurfaceComponent
  readonly state?: Record<string, unknown>
  readonly params: Record<string, unknown>
}

/** catalog 里的能力。 */
interface CapabilityMeta {
  readonly id: string
  readonly title: string
  readonly clientUrl?: string
  readonly surfaces?: readonly { readonly id: string; readonly title: string }[]
}

let nextId = 1

/** 读取 JSON，失败时抛出服务端文本。 */
async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init)
  if (!response.ok) {
    const text = await response.text()
    throw new Error(text === '' ? `HTTP ${response.status}` : text)
  }
  return await response.json() as T
}

/**
 * 读取一行 SSE：返回事件名与数据。
 * @param response - fetch 响应。
 * @param onEvent - 事件回调。
 */
async function readSse(
  response: Response,
  onEvent: (event: string, data: Record<string, unknown>) => void,
): Promise<void> {
  if (response.body === null) throw new Error('没有响应体')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let split = buffer.indexOf('\n\n')
    while (split >= 0) {
      const block = buffer.slice(0, split)
      buffer = buffer.slice(split + 2)
      let event = 'message'
      let data = ''
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim()
        else if (line.startsWith('data:')) data += line.slice(5).trim()
      }
      if (data !== '') {
        try {
          onEvent(event, JSON.parse(data) as Record<string, unknown>)
        } catch {
          // 坏事件按数据错误处理：不把它当成功。
          throw new Error('宿主返回了无法解析的 SSE 数据')
        }
      }
      split = buffer.indexOf('\n\n')
    }
  }
}

/**
 * Atelier 第一片：一个输入框、真实宿主、会话/方式投影。
 * @returns 应用。
 */
function App() {
  const [sessionId, setSessionId] = useState('')
  const [messages, setMessages] = useState<Message[]>([])
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [sessions, setSessions] = useState<SessionRow[]>([])
  const [showSessions, setShowSessions] = useState(false)
  const [profile, setProfile] = useState<Profile>()
  const [showProfile, setShowProfile] = useState(false)
  const [pendingConfirm, setPendingConfirm] = useState<{ token: string; message: string }>()
  const [catalog, setCatalog] = useState<readonly CapabilityMeta[]>([])
  const [surface, setSurface] = useState<OpenSurface>()
  const composer = useRef<HTMLTextAreaElement>(null)

  const loadSessions = async (): Promise<void> => {
    const receipt = await json<{ status: string; result?: { sessions?: SessionRow[] }; error?: { message: string } }>('/api/atelier/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actionId: 'harness.session.list', args: {} }),
    })
    if (receipt.status !== 'done') throw new Error(receipt.error?.message ?? '会话列表读取失败')
    setSessions(receipt.result?.sessions ?? [])
  }

  const refresh = async (): Promise<void> => {
    const status = await json<{ sessionId: string }>('/api/status')
    setSessionId(status.sessionId)
    await loadSessions()
    const catalogBody = await json<{ capabilities: CapabilityMeta[] }>('/api/atelier/catalog')
    setCatalog(catalogBody.capabilities)
  }

  useEffect(() => {
    void refresh().catch((failure: unknown) => {
      setError(failure instanceof Error ? failure.message : String(failure))
    })
  }, [])

  const openSurface = async (capabilityId: string, fullSurfaceId: string, state: Record<string, unknown> | undefined, params: Record<string, unknown>): Promise<void> => {
    const meta = catalog.find((entry) => entry.id === capabilityId)
    if (meta?.clientUrl === undefined) return
    const module = await import(/* @vite-ignore */ meta.clientUrl) as {
      surfaces?: Record<string, (host: { React: typeof import('react'); h: typeof import('react').createElement }) => SurfaceComponent>
    }
    const localId = fullSurfaceId.startsWith(`${capabilityId}.`) ? fullSurfaceId.slice(capabilityId.length + 1) : fullSurfaceId
    const factory = module.surfaces?.[localId]
    if (factory === undefined) return
    const component = factory({ React, h: React.createElement })
    setSurface({ title: meta.title, component, state, params })
  }

  const send = async (): Promise<void> => {
    const text = draft.trim()
    if (text === '' || busy) return
    setDraft('')
    setError(undefined)
    setBusy(true)
    const userId = nextId++
    const assistantId = nextId++
    setMessages((current) => [
      ...current,
      { id: userId, role: 'user', text },
      { id: assistantId, role: 'assistant', text: '' },
    ])
    try {
      const context = messages
        .filter((message) => message.role !== 'note')
        .slice(-6)
        .map((message) => `${message.role === 'user' ? '用户' : '助手'}：${message.text}`)
        .join('\n')
      const intent = await json<{
        kind: 'act' | 'pass' | 'clarify' | 'unsupported'
        action?: string
        args?: Record<string, unknown>
        question?: string
        closest?: string[]
      }>('/api/atelier/intent', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: text, ...(context === '' ? {} : { context }) }),
      })
      if (intent.kind === 'act' && intent.action !== undefined) {
        const receipt = await json<{
          status: string
          receipt?: string
          result?: {
            notes?: readonly { id: string; text: string }[]
            sessions?: readonly SessionRow[]
            profile?: Profile
            planning?: boolean
          }
          error?: { message: string }
          confirmation?: { token: string; message: string }
          projection?: { surfaceId: string; params: Record<string, unknown> }
        }>('/api/atelier/action', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ actionId: intent.action, args: intent.args ?? {} }),
        })
        if (receipt.status === 'confirmation_required') {
          setPendingConfirm({ token: receipt.confirmation?.token ?? '', message: receipt.confirmation?.message ?? '这个动作需要确认。' })
          setMessages((current) => current.map((message) =>
            message.id === assistantId ? { ...message, text: receipt.confirmation?.message ?? '这个动作需要确认。' } : message,
          ))
          return
        }
        if (receipt.status !== 'done') {
          throw new Error(receipt.error?.message ?? `动作没有完成：${receipt.status}`)
        }
        const lines = [receipt.receipt ?? '已完成']
        for (const note of receipt.result?.notes ?? []) lines.push(`· ${note.text}`)
        for (const session of receipt.result?.sessions ?? []) lines.push(`· ${session.title === '' || session.title === undefined ? '未命名会话' : session.title}`)
        if (receipt.result?.profile !== undefined) {
          lines.push(`方式：${receipt.result.profile.title ?? receipt.result.profile.id}`)
          if (receipt.result.profile.description !== undefined && receipt.result.profile.description !== '') lines.push(receipt.result.profile.description as string)
        }
        setMessages((current) => current.map((message) =>
          message.id === assistantId
            ? {
                ...message,
                role: 'action',
                title: catalog.find((entry) => entry.id === intent.action?.split('.').slice(0, 2).join('.'))?.title ?? intent.action,
                text: lines.join('\n'),
              }
            : message,
        ))
        if (receipt.projection !== undefined) {
          const capabilityId = intent.action.split('.').slice(0, 2).join('.')
          await openSurface(capabilityId, receipt.projection.surfaceId, receipt.result as Record<string, unknown> | undefined, receipt.projection.params)
        }
        if (receipt.result?.sessions !== undefined) setSessions([...receipt.result.sessions])
        return
      }
      if (intent.kind === 'clarify') {
        setMessages((current) => current.map((message) =>
          message.id === assistantId ? { ...message, text: intent.question ?? '能再说具体一点吗？' } : message,
        ))
        return
      }
      if (intent.kind === 'unsupported') {
        const closest = intent.closest === undefined || intent.closest.length === 0 ? '' : `\n最接近：${intent.closest.join(' / ')}`
        setMessages((current) => current.map((message) =>
          message.id === assistantId ? { ...message, text: `没有这个动作。${closest}` } : message,
        ))
        return
      }
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: text }),
      })
      if (!response.ok) {
        const body = await response.text()
        throw new Error(body === '' ? `HTTP ${response.status}` : body)
      }
      await readSse(response, (event, data) => {
        if (event === 'delta' && typeof data.text === 'string') {
          setMessages((current) => current.map((message) =>
            message.id === assistantId ? { ...message, text: message.text + data.text as string } : message,
          ))
        } else if (event === 'tool' && typeof data.name === 'string') {
          setMessages((current) => [
            ...current,
            { id: nextId++, role: 'note', text: `调用 ${data.name}` },
          ])
        } else if (event === 'error') {
          const message = typeof data.message === 'string' ? data.message : '运行失败'
          setError(message)
        }
      })
      await refresh()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
      setMessages((current) => current.filter((message) => message.id !== assistantId))
    } finally {
      setBusy(false)
      composer.current?.focus()
    }
  }

  const openSessions = async (): Promise<void> => {
    setShowSessions(true)
    try {
      await loadSessions()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    }
  }

  const openProfile = async (): Promise<void> => {
    try {
      const receipt = await json<{
        status: string
        result?: { profile?: Profile; planning?: boolean }
        error?: { message: string }
      }>('/api/atelier/action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ actionId: 'harness.inspect.profile', args: {} }),
      })
      if (receipt.status !== 'done' || receipt.result?.profile === undefined) {
        throw new Error(receipt.error?.message ?? '当前方式读取失败')
      }
      setProfile({ ...receipt.result.profile, planning: receipt.result.planning })
      setShowProfile(true)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    }
  }

  const requestClear = async (): Promise<void> => {
    try {
      const receipt = await json<{
        status: string
        receipt?: string
        error?: { message: string }
        confirmation?: { token: string; message: string }
      }>('/api/atelier/action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ actionId: 'harness.session.clear', args: {} }),
      })
      if (receipt.status === 'confirmation_required') {
        setPendingConfirm({ token: receipt.confirmation?.token ?? '', message: receipt.confirmation?.message ?? '将删除全部会话，不可恢复。' })
        return
      }
      if (receipt.status !== 'done') throw new Error(receipt.error?.message ?? '清空没有完成')
      setMessages([])
      setShowSessions(false)
      await refresh()
      setMessages([{ id: nextId++, role: 'note', text: receipt.receipt ?? '已清空' }])
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    }
  }

  const confirmPending = async (): Promise<void> => {
    if (pendingConfirm === undefined) return
    try {
      const receipt = await json<{ status: string; receipt?: string; error?: { message: string }; result?: { removed?: number } }>(
        '/api/atelier/confirm',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: pendingConfirm.token }),
        },
      )
      if (receipt.status !== 'done') throw new Error(receipt.error?.message ?? '确认没有完成')
      setPendingConfirm(undefined)
      setMessages((current) => [...current, { id: nextId++, role: 'note', text: receipt.receipt ?? '已完成' }])
      await refresh()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    }
  }

  const invokeSurface = async (actionId: string, args: Record<string, unknown>): Promise<void> => {
    const receipt = await json<{ status: string; error?: { message: string }; result?: Record<string, unknown> }>('/api/atelier/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actionId, args }),
    })
    if (receipt.status !== 'done') {
      setError(receipt.error?.message ?? '动作没有完成')
      return
    }
    if (receipt.result !== undefined && surface !== undefined) {
      setSurface({ ...surface, state: receipt.result })
    }
  }

  const SurfaceView = surface?.component

  return (
    <div className="atelier">
      <header className="bar">
        <span className="mark">Atelier</span>
        <span className="session-id">{sessionId === '' ? '连接中' : sessionId}</span>
        <div className="bar-actions">
          <button type="button" className="quiet" onClick={() => void openProfile()} aria-label="查看当前方式">方式</button>
          <button type="button" className="quiet" onClick={() => void openSessions()} aria-label="查看会话">会话</button>
        </div>
      </header>

      <main className="stage">
        {messages.length === 0 ? (
          <div className="empty">
            <h1>说说你要做什么</h1>
            <p>一个输入框。系统自己判断是聊天、做事，还是打开一个界面。</p>
            {catalog.length === 0 ? null : (
              <p className="empty-capabilities">现在能调用：{catalog.map((entry) => entry.title).join('、')}</p>
            )}
          </div>
        ) : (
          <ol className="timeline">
            {messages.map((message) => (
              <li key={message.id} className={`message ${message.role}`}>
                {message.role === 'action' && message.title !== undefined ? <span className="action-mark">{message.title}</span> : null}
                {message.text === '' && message.role === 'assistant' ? <span className="thinking">…</span> : message.text}
              </li>
            ))}
          </ol>
        )}
      </main>

      {error === undefined ? null : <p className="error" role="alert">{error}</p>}

      {pendingConfirm === undefined ? null : (
        <div className="confirm-bar" role="group" aria-label="动作确认">
          <span>{pendingConfirm.message}</span>
          <div>
            <button type="button" className="quiet" onClick={() => setPendingConfirm(undefined)}>保留</button>
            <button type="button" className="danger" onClick={() => void confirmPending()}>确认</button>
          </div>
        </div>
      )}

      <footer className="composer">
        <textarea
          ref={composer}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              void send()
            }
          }}
          placeholder={busy ? '正在处理…' : '有什么想做的？'}
          rows={1}
          disabled={busy}
        />
        <button type="button" className="send" onClick={() => void send()} disabled={busy || draft.trim() === ''}>
          发送
        </button>
      </footer>

      {surface === undefined ? null : (
        <div className="sheet-backdrop" onClick={() => setSurface(undefined)}>
          <section className="sheet" onClick={(event) => event.stopPropagation()}>
            <header>
              <h2>{surface.title}</h2>
              <button type="button" className="quiet" onClick={() => setSurface(undefined)}>关闭</button>
            </header>
            {React.createElement(SurfaceView!, { state: surface.state, params: surface.params, invoke: invokeSurface })}
          </section>
        </div>
      )}

      {showProfile ? (
        <div className="sheet-backdrop" onClick={() => setShowProfile(false)}>
          <section className="sheet" onClick={(event) => event.stopPropagation()}>
            <header>
              <h2>当前方式</h2>
              <button type="button" className="quiet" onClick={() => setShowProfile(false)}>关闭</button>
            </header>
            <dl>
              <dt>方式</dt><dd>{profile?.title ?? profile?.id ?? '未记录'}</dd>
              <dt>说明</dt><dd>{profile?.description === '' ? '没有说明' : profile?.description ?? '没有说明'}</dd>
              <dt>组织</dt><dd>{profile?.organization ?? '未知'}</dd>
              <dt>计划</dt><dd>{profile?.planning === true ? '开启' : '关闭'}</dd>
            </dl>
            <p className="footnote">这张卡只在查验时出现，不常驻。</p>
          </section>
        </div>
      ) : null}

      {showSessions ? (
        <div className="sheet-backdrop" onClick={() => setShowSessions(false)}>
          <section className="sheet" onClick={(event) => event.stopPropagation()}>
            <header>
              <h2>会话</h2>
              <button type="button" className="quiet" onClick={() => setShowSessions(false)}>关闭</button>
            </header>
            <div className="session-list">
              {sessions.length === 0 ? <p className="muted">还没有保存的会话</p> : sessions.map((session) => (
                <div key={session.id} className={`session-row ${session.id === sessionId ? 'current' : ''}`}>
                  <span>{session.title === '' || session.title === undefined ? '未命名会话' : session.title}</span>
                  <span className="muted">{session.id === sessionId ? '当前' : ''}</span>
                </div>
              ))}
            </div>
            <button type="button" className="danger-link" onClick={() => void requestClear()}>清空全部会话</button>
          </section>
        </div>
      ) : null}
    </div>
  )
}

const root = document.getElementById('root')
if (root === null) throw new Error('missing #root')
createRoot(root).render(<App />)
