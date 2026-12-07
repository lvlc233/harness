import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  ChevronDown,
  Download,
  FolderPlus,
  GitFork,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Trash2,
  Workflow,
} from 'lucide-react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { relativeTime } from '@new-harness/client-ui-core/format'
import { modKey } from '@new-harness/client-ui-core/platform'
import type { Session } from '@new-harness/client-ui-core/types'
import { ConfirmDialog } from '@new-harness/client-ui-kit/ConfirmDialog'
import { Menu, MenuItem } from '@new-harness/client-ui-kit/Logo'
import { Modal } from '@new-harness/client-ui-kit/Modal'

interface SessionMenuState {
  session: Session
  x: number
  y: number
}

function isSameDay(a: number, b: number) {
  const first = new Date(a)
  const second = new Date(b)
  return (
    first.getFullYear() === second.getFullYear() &&
    first.getMonth() === second.getMonth() &&
    first.getDate() === second.getDate()
  )
}

/**
 * Chat 自带的会话栏：工作区选择、搜索、新建会话与会话分组。
 * 只在 chat 视图里出现，收起状态由 store.sidebarOpen 控制（Cmd/Ctrl+B）。
 */
export function ChatSessions() {
  const projects = useUIStore((state) => state.projects)
  const sessions = useUIStore((state) => state.sessions)
  const activeProjectId = useUIStore((state) => state.activeProjectId)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const open = useUIStore((state) => state.sidebarOpen)
  const setOpen = useUIStore((state) => state.setSidebarOpen)
  const setActiveSession = useUIStore((state) => state.setActiveSession)
  const createSession = useUIStore((state) => state.createSession)
  const modes = useUIStore((state) => state.modes)
  const modesLoaded = useUIStore((state) => state.modesLoaded)
  const modesError = useUIStore((state) => state.modesError)
  const refreshModes = useUIStore((state) => state.refreshModes)
  const sessionsLoaded = useUIStore((state) => state.sessionsLoaded)
  const sessionsError = useUIStore((state) => state.sessionsError)
  const deleteSession = useUIStore((state) => state.deleteSession)
  const renameSession = useUIStore((state) => state.renameSession)
  const togglePin = useUIStore((state) => state.togglePin)
  const forkSession = useUIStore((state) => state.forkSession)
  const exportSession = useUIStore((state) => state.exportSession)
  const pushToast = useUIStore((state) => state.pushToast)

  const [query, setQuery] = useState('')
  const [newMenuOpen, setNewMenuOpen] = useState(false)
  const [sessionMenu, setSessionMenu] = useState<SessionMenuState | null>(null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [forkTarget, setForkTarget] = useState<Session | null>(null)
  const [forkPrompt, setForkPrompt] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<Session | null>(null)

  const activeProject = projects.find((project) => project.id === activeProjectId) ?? projects[0]

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const scoped = sessions.filter((session) => session.projectId === activeProjectId)
    if (!needle) return scoped
    return scoped.filter((session) => {
      if (session.title.toLowerCase().includes(needle)) return true
      return session.messages.some(
        (item) =>
          (item.kind === 'user' || item.kind === 'assistant' || item.kind === 'reasoning') &&
          item.text.toLowerCase().includes(needle),
      )
    })
  }, [sessions, activeProjectId, query])

  const groups = useMemo(() => {
    const now = Date.now()
    const pinned = filtered.filter((session) => session.pinned)
    const rest = filtered
      .filter((session) => !session.pinned)
      .sort((a, b) => b.updatedAt - a.updatedAt)
    const today = rest.filter((session) => isSameDay(session.updatedAt, now))
    const yesterday = rest.filter(
      (session) =>
        !isSameDay(session.updatedAt, now) && isSameDay(session.updatedAt, now - 24 * 60 * 60 * 1000),
    )
    const earlier = rest.filter(
      (session) =>
        !isSameDay(session.updatedAt, now) &&
        !isSameDay(session.updatedAt, now - 24 * 60 * 60 * 1000),
    )
    return [
      { label: '已置顶', items: pinned },
      { label: '今天', items: today },
      { label: '昨天', items: yesterday },
      { label: '更早', items: earlier },
    ].filter((group) => group.items.length > 0)
  }, [filtered])

  const openSessionMenu = (event: React.MouseEvent, session: Session) => {
    event.stopPropagation()
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    setSessionMenu({
      session,
      x: Math.min(rect.right - 200, window.innerWidth - 216),
      y: Math.min(rect.bottom + 4, window.innerHeight - 280),
    })
  }

  const startRename = (session: Session) => {
    setRenamingId(session.id)
    setRenameValue(session.title)
    setSessionMenu(null)
  }

  const commitRename = () => {
    if (renamingId) renameSession(renamingId, renameValue)
    setRenamingId(null)
  }

  const commitFork = () => {
    const prompt = forkPrompt.trim()
    if (!forkTarget || !prompt) return
    forkSession(forkTarget.id, prompt)
    setForkTarget(null)
    setForkPrompt('')
  }

  const selectSession = (session: Session) => {
    setActiveSession(session.id)
    if (window.innerWidth <= 960) setOpen(false)
  }

  if (!open) {
    return (
      <button
        type="button"
        className="session-reveal"
        onClick={() => setOpen(true)}
        aria-label="展开会话栏"
        title={`展开会话栏 · ${modKey('B')}`}
      >
        <PanelLeftOpen size={15} />
        <span className="session-reveal-label">会话</span>
      </button>
    )
  }

  return (
    <>
      <aside className="session-panel" aria-label="工作区与会话">
        <div className="session-panel-head">
          <WorkspacePicker />
          <button
            type="button"
            className="session-panel-close icon-btn"
            onClick={() => setOpen(false)}
            aria-label="收起会话栏"
            title={`收起会话栏 · ${modKey('B')}`}
          >
            <PanelLeftClose size={16} />
          </button>
        </div>

        <div style={{ display: 'flex', gap: 4, alignItems: 'stretch' }}>
          <button type="button" className="session-new" style={{ flex: 1 }} onClick={() => createSession()}>
            <span className="plus">
              <Plus size={13} strokeWidth={2.2} />
            </span>
            新建会话
            <span className="session-new-hint truncate" title={activeProject?.path}>
              {activeProject?.name}
            </span>
          </button>
          <div className="menu-anchor">
            <button
              type="button"
              className="icon-btn"
              aria-label="按模式新建会话"
              aria-haspopup="menu"
              aria-expanded={newMenuOpen}
              title="按模式新建会话"
              onClick={() => setNewMenuOpen((open) => !open)}
            >
              <ChevronDown size={13} />
            </button>
            <Menu open={newMenuOpen} onClose={() => setNewMenuOpen(false)} align="left" width={252}>
              <div className="menu-label">按模式新建会话</div>
              <MenuItem
                icon={<Plus size={14} />}
                onClick={() => {
                  createSession()
                  setNewMenuOpen(false)
                }}
              >
                默认模式
              </MenuItem>
              {modes.map((mode) => (
                <MenuItem
                  key={mode.id}
                  icon={<Workflow size={14} />}
                  hint={mode.builtin ? '内置' : undefined}
                  onClick={() => {
                    createSession(undefined, mode.id)
                    setNewMenuOpen(false)
                  }}
                >
                  {mode.id}
                </MenuItem>
              ))}
              {modes.length === 0 && (
                <div className="menu-foot" role={modesError === undefined ? 'note' : 'alert'}>
                  {!modesLoaded
                    ? '正在读取模式列表…'
                    : modesError !== undefined
                      ? `模式列表读取失败：${modesError}`
                      : '服务端没有返回模式列表；仍可用服务端默认模式发第一条消息。'}
                </div>
              )}
              {modesError !== undefined && (
                <button type="button" className="menu-item" onClick={() => void refreshModes()}>
                  重新读取模式
                </button>
              )}
            </Menu>
          </div>
        </div>

        <label className="session-search">
          <Search size={13} />
          <input
            id="session-search-input"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索会话与消息"
            aria-label="搜索会话与消息"
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                setQuery('')
                event.currentTarget.blur()
              }
            }}
          />
          {query ? (
            <button
              type="button"
              className="search-hint icon-btn sm"
              onClick={() => setQuery('')}
              aria-label="清除搜索"
            >
              <span style={{ fontSize: 14, lineHeight: 1 }}>×</span>
            </button>
          ) : (
            <span className="search-hint kbd" style={{ border: 0, background: 'transparent' }}>
              {modKey('F')}
            </span>
          )}
        </label>

        <div className="session-scroll">
          {/* 加载、失败与真空态分开：请求失败不能被当成“还没有会话”。 */}
          {sessionsError !== undefined && (
            <div className="session-empty" role="alert" style={{ color: 'var(--danger)' }}>
              会话列表读取失败：{sessionsError}
            </div>
          )}
          {!sessionsLoaded && sessionsError === undefined && (
            <div className="session-empty" role="status">正在读取会话…</div>
          )}
          {sessionsLoaded && sessionsError === undefined && groups.length === 0 && (
            <div className="session-empty">
              {query ? '没有匹配的会话' : '还没有会话。发送第一条消息就会创建。'}
            </div>
          )}
          {groups.map((group) => (
            <section className="session-group" key={group.label}>
              <div className="session-group-label">
                <span>{group.label}</span>
                <span className="count">{group.items.length}</span>
              </div>
              {group.items.map((session) => {
                const running = session.status === 'running'
                const waiting = session.status === 'waiting'
                return (
                  <div
                    key={session.id}
                    className="session-row"
                    data-active={session.id === activeSessionId}
                    role="button"
                    tabIndex={0}
                    onClick={() => selectSession(session)}
                    onKeyDown={(event) => {
                      // 只处理行本身获得焦点时的 Enter/Space；行内改名 input 与「会话操作」按钮的按键不能被吞掉。
                      if (event.target !== event.currentTarget) return
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        selectSession(session)
                      }
                    }}
                    onDoubleClick={() => startRename(session)}
                  >
                    <span className="session-status" data-status={session.status}>
                      {running ? (
                        <span className="dot pulse" style={{ background: 'var(--info)' }} />
                      ) : waiting ? (
                        <span className="dot" style={{ background: 'var(--warning)' }} />
                      ) : session.status === 'error' ? (
                        <span className="dot" style={{ background: 'var(--danger)' }} />
                      ) : (
                        <span className="dot" style={{ opacity: 0.25 }} />
                      )}
                    </span>
                    {renamingId === session.id ? (
                      <input
                        className="thread-title-input"
                        style={{ minWidth: 0, width: '100%', height: 24, fontSize: 12.5 }}
                        value={renameValue}
                        autoFocus
                        onChange={(event) => setRenameValue(event.target.value)}
                        onClick={(event) => event.stopPropagation()}
                        onDoubleClick={(event) => event.stopPropagation()}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') commitRename()
                          if (event.key === 'Escape') setRenamingId(null)
                        }}
                        onBlur={commitRename}
                      />
                    ) : (
                      <>
                        <span className="session-title">{session.title}</span>
                        {/* 打开失败的原因落在这一行：红点旁边给出可读原因，悬停看全文。 */}
                        {session.loadError !== undefined && (
                          <span className="session-error" title={session.loadError}>
                            {session.loadError}
                          </span>
                        )}
                        {session.mode !== undefined && (
                          <span
                            className="chip mono"
                            style={{ height: 15, padding: '0 4px', fontSize: 9.5 }}
                            title={`模式 ${session.mode}（创建会话时确定）`}
                          >
                            {session.mode}
                          </span>
                        )}
                        {session.pinned && <Pin size={10} className="session-pin" />}
                        <span className="session-time">{relativeTime(session.updatedAt)}</span>
                        <button
                          type="button"
                          className="session-more"
                          onClick={(event) => openSessionMenu(event, session)}
                          aria-label="会话操作"
                        >
                          <MoreHorizontal size={14} />
                        </button>
                      </>
                    )}
                  </div>
                )
              })}
            </section>
          ))}
        </div>
      </aside>
      <div
        className="session-scrim"
        role="presentation"
        onClick={() => setOpen(false)}
        aria-hidden="true"
      />

      {sessionMenu &&
        createPortal(
          <SessionContextMenu
            state={sessionMenu}
            onClose={() => setSessionMenu(null)}
            onRename={() => startRename(sessionMenu.session)}
            onPin={() => {
              togglePin(sessionMenu.session.id)
              pushToast(sessionMenu.session.pinned ? '已取消置顶' : '已置顶会话', 'info')
              setSessionMenu(null)
            }}
            onFork={() => {
              setForkTarget(sessionMenu.session)
              setForkPrompt('')
              setSessionMenu(null)
            }}
            onExport={() => {
              exportSession(sessionMenu.session.id)
              setSessionMenu(null)
            }}
            onDelete={() => {
              setDeleteTarget(sessionMenu.session)
              setSessionMenu(null)
            }}
          />,
          document.body,
        )}

      <Modal
        open={forkTarget !== null}
        onClose={() => setForkTarget(null)}
        title="创建分支"
        description="填写新分支要执行的指令。原会话保持不变。"
      >
        <div className="form-field">
          <label htmlFor="fork-prompt">分支指令</label>
          <input
            id="fork-prompt"
            value={forkPrompt}
            autoFocus
            onChange={(event) => setForkPrompt(event.target.value)}
            placeholder="例如：沿这条线索继续排查"
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitFork()
            }}
          />
        </div>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={() => setForkTarget(null)}>
            取消
          </button>
          <button type="button" className="btn btn-primary" onClick={commitFork} disabled={!forkPrompt.trim()}>
            创建分支
          </button>
        </div>
      </Modal>
      <ConfirmDialog
        open={deleteTarget !== null}
        title="删除会话"
        description="会话将移入已删除，列表和刷新后都不再显示；运行记录仍保留。"
        confirmLabel="删除会话"
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (deleteTarget) deleteSession(deleteTarget.id)
          setDeleteTarget(null)
        }}
      >
        {deleteTarget && <div className="confirm-target">{deleteTarget.title}</div>}
        <p className="confirm-note">运行中或等待响应的会话会被服务拒绝删除，请先停止运行。</p>
      </ConfirmDialog>
    </>
  )
}

/** 工作区选择器：会话栏顶部与 hero 共用。显示当前名 + 完整路径，列出全部工作区与会话数。 */
export function WorkspacePicker({ compact = false }: { compact?: boolean }) {
  const projects = useUIStore((state) => state.projects)
  const sessions = useUIStore((state) => state.sessions)
  const activeProjectId = useUIStore((state) => state.activeProjectId)
  const setActiveProject = useUIStore((state) => state.setActiveProject)
  const [menuOpen, setMenuOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)

  const active = projects.find((project) => project.id === activeProjectId) ?? projects[0]

  return (
    <div className="workspace-picker menu-anchor" data-compact={compact ? 'true' : undefined}>
      <button
        ref={triggerRef}
        type="button"
        className="workspace-switch"
        onClick={() => setMenuOpen((open) => !open)}
        aria-label="切换工作区"
        aria-expanded={menuOpen}
        title={active ? `${active.name} · ${active.path}` : '切换工作区'}
      >
        <span
          className="workspace-glyph"
          style={active ? { background: `linear-gradient(145deg, ${active.color}, ${active.color}bb)` } : undefined}
        >
          {active?.name.slice(0, 1).toUpperCase()}
        </span>
        <span className="workspace-meta">
          <span className="workspace-name">
            {active?.name}
            {active?.id === 'harness' && (
              <span className="chip mono" style={{ height: 16, padding: '0 5px' }}>
                主
              </span>
            )}
          </span>
          <span className="workspace-path truncate">{active?.path}</span>
        </span>
        <ChevronDown size={13} className="workspace-chev" />
      </button>

      {/* 菜单挂在 body 上：会话栏与 hero 的滚动容器都会裁掉溢出内容。 */}
      <WorkspaceMenu
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        triggerRef={triggerRef}
        width={compact ? 300 : 288}
      >
        <div className="menu-label">工作区</div>
        {projects.map((project) => {
          const count = sessions.filter((session) => session.projectId === project.id).length
          return (
            <button
              type="button"
              className="menu-item workspace-option"
              key={project.id}
              data-active={project.id === activeProjectId}
              onClick={() => {
                setActiveProject(project.id)
                setMenuOpen(false)
              }}
            >
              <span
                className="workspace-glyph sm"
                style={{ background: `linear-gradient(145deg, ${project.color}, ${project.color}bb)` }}
              >
                {project.name.slice(0, 1).toUpperCase()}
              </span>
              <span className="workspace-option-text">
                <span className="workspace-option-name">{project.name}</span>
                <span className="workspace-option-path mono truncate">{project.path}</span>
              </span>
              <span className="menu-hint">{count} 个会话</span>
              {project.id === activeProjectId && <span className="menu-check">✓</span>}
            </button>
          )
        })}
      </WorkspaceMenu>

    </div>
  )
}

function WorkspaceMenu({
  open,
  onClose,
  triggerRef,
  width,
  children,
}: {
  open: boolean
  onClose: () => void
  triggerRef: React.RefObject<HTMLButtonElement | null>
  width: number
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)

  useLayoutEffect(() => {
    if (!open) {
      setPos(null)
      return
    }
    const anchor = triggerRef.current
    const el = ref.current
    if (!anchor || !el) return
    const rect = anchor.getBoundingClientRect()
    const height = el.offsetHeight
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))
    let top = rect.bottom + 6
    if (top + height > window.innerHeight - 8) top = Math.max(8, rect.top - 6 - height)
    setPos({ left, top })
  }, [open, triggerRef, width])

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (ref.current?.contains(target) || triggerRef.current?.contains(target)) return
      onClose()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, onClose, triggerRef])

  if (!open) return null

  return createPortal(
    <div
      ref={ref}
      className="menu workspace-menu"
      role="menu"
      style={{
        position: 'fixed',
        left: pos?.left ?? -9999,
        top: pos?.top ?? -9999,
        width,
        visibility: pos ? 'visible' : 'hidden',
      }}
    >
      {children}
    </div>,
    document.body,
  )
}

function SessionContextMenu({
  state,
  onClose,
  onRename,
  onPin,
  onFork,
  onExport,
  onDelete,
}: {
  state: SessionMenuState
  onClose: () => void
  onRename: () => void
  onPin: () => void
  onFork: () => void
  onExport: () => void
  onDelete: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  return (
    <div
      ref={ref}
      className="menu"
      style={{ position: 'fixed', top: state.y, left: state.x, width: 202 }}
      role="menu"
    >
      <div className="menu-label truncate">{state.session.title}</div>
      <button type="button" className="menu-item" onClick={onRename}>
        <Pencil size={14} /> 重命名
      </button>
      <button type="button" className="menu-item" onClick={onPin}>
        {state.session.pinned ? <PinOff size={14} /> : <Pin size={14} />}
        {state.session.pinned ? '取消置顶' : '置顶会话'}
      </button>
      <button type="button" className="menu-item" onClick={onFork}>
        <GitFork size={14} /> 创建分支
      </button>
      <button type="button" className="menu-item" onClick={onExport}>
        <Download size={14} /> 导出 Markdown
      </button>
      <div className="menu-sep" />
      <button type="button" className="menu-item" data-danger="true" onClick={onDelete}>
        <Trash2 size={14} /> 删除会话
      </button>
    </div>
  )
}


