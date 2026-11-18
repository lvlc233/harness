import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ChevronDown,
  Download,
  FolderPlus,
  GitFork,
  HardDrive,
  MoreHorizontal,
  PanelLeftClose,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Trash2,
} from 'lucide-react'
import { useUIStore } from '../../lib/store'
import { compactNumber, relativeTime } from '../../lib/format'
import { modKey } from '../../lib/platform'
import type { Session } from '../../types'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { Menu, MenuItem } from '../ui/Logo'
import { Modal } from '../ui/Modal'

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

export function Sidebar() {
  const projects = useUIStore((state) => state.projects)
  const sessions = useUIStore((state) => state.sessions)
  const activeProjectId = useUIStore((state) => state.activeProjectId)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const usage = useUIStore((state) => state.usage)
  const sidebarOpen = useUIStore((state) => state.sidebarOpen)
  const setActiveProject = useUIStore((state) => state.setActiveProject)
  const setActiveSession = useUIStore((state) => state.setActiveSession)
  const createSession = useUIStore((state) => state.createSession)
  const deleteSession = useUIStore((state) => state.deleteSession)
  const renameSession = useUIStore((state) => state.renameSession)
  const togglePin = useUIStore((state) => state.togglePin)
  const forkSession = useUIStore((state) => state.forkSession)
  const exportSession = useUIStore((state) => state.exportSession)
  const setView = useUIStore((state) => state.setView)
  const setUsageRange = useUIStore((state) => state.setUsageRange)
  const setSidebarOpen = useUIStore((state) => state.setSidebarOpen)
  const pushToast = useUIStore((state) => state.pushToast)

  const [query, setQuery] = useState('')
  const [projectMenu, setProjectMenu] = useState(false)
  const [addProjectOpen, setAddProjectOpen] = useState(false)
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

  const weeklyTokens = usage.slice(-7).reduce((total, day) => total + day.input + day.output, 0)
  const weeklyBudget = 1_800_000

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
    if (window.innerWidth <= 960) setSidebarOpen(false)
  }

  return (
    <>
      <aside className="sidebar" aria-label="工作区与会话" inert={!sidebarOpen}>
        <div className="sidebar-top">
          <div className="menu-anchor">
            <button
              type="button"
              className="project-switch"
              onClick={() => setProjectMenu((open) => !open)}
              aria-label="切换工作区"
            >
              <span
                className="project-glyph"
                style={{ background: `linear-gradient(145deg, ${activeProject.color}, ${activeProject.color}bb)` }}
              >
                {activeProject.name.slice(0, 1).toUpperCase()}
              </span>
              <span className="project-meta">
                <span className="project-name">
                  {activeProject.name}
                  {activeProject.id === 'harness' && <span className="chip mono" style={{ height: 16, padding: '0 5px' }}>主</span>}
                </span>
                <span className="project-path truncate">{activeProject.path}</span>
              </span>
              <ChevronDown size={14} className="chev" />
            </button>
            <Menu open={projectMenu} onClose={() => setProjectMenu(false)} align="left" width={246}>
              <div className="menu-label">工作区</div>
              {projects.map((project) => (
                <MenuItem
                  key={project.id}
                  active={project.id === activeProjectId}
                  icon={
                    <span
                      className="project-glyph"
                      style={{
                        width: 20,
                        height: 20,
                        background: `linear-gradient(145deg, ${project.color}, ${project.color}bb)`,
                        fontSize: 9,
                      }}
                    >
                      {project.name.slice(0, 1).toUpperCase()}
                    </span>
                  }
                  hint={`${sessions.filter((session) => session.projectId === project.id).length}`}
                  onClick={() => {
                    setActiveProject(project.id)
                    setProjectMenu(false)
                  }}
                >
                  {project.name}
                </MenuItem>
              ))}
              <div className="menu-sep" />
              <MenuItem icon={<FolderPlus size={14} />} onClick={() => {
                setAddProjectOpen(true)
                setProjectMenu(false)
              }}>
                添加本地工作区…
              </MenuItem>
              <MenuItem icon={<HardDrive size={14} />} onClick={() => {
                setView('files')
                setProjectMenu(false)
              }}>
                浏览工作区文件
              </MenuItem>
            </Menu>
          </div>
          <button
            type="button"
            className="sidebar-close icon-btn"
            onClick={() => setSidebarOpen(false)}
            aria-label="收起会话栏"
            title="收起会话栏"
          >
            <PanelLeftClose size={16} />
          </button>
        </div>

        <button type="button" className="new-session" onClick={() => createSession()}>
          <span className="plus">
            <Plus size={13} strokeWidth={2.2} />
          </span>
          新建会话
          <span className="kbd">{modKey('N')}</span>
        </button>

        <label className="sidebar-search">
          <Search size={13} />
          <input
            id="sidebar-search-input"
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
          {groups.length === 0 && (
            <div className="session-empty">
              {query ? '没有匹配的会话' : '还没有会话，新建一个开始。'}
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

        <div className="sidebar-foot">
          <button
            type="button"
            className="sidebar-usage"
            onClick={() => {
              setUsageRange('7')
              setView('insights')
            }}
          >
            <span className="sidebar-usage-top">
              <span>最近 7 天用量</span>
              <b>{compactNumber(weeklyTokens)}</b>
            </span>
            <span className="sidebar-usage-bar">
              <i style={{ width: `${Math.min(100, Math.round((weeklyTokens / weeklyBudget) * 100))}%` }} />
            </span>
          </button>
          <button type="button" className="sidebar-path" onClick={() => setView('files')}>
            <HardDrive size={11} />
            <span>{activeProject.path}</span>
            <span className="local-badge">本地</span>
          </button>
        </div>
      </aside>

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

      <AddProjectModal open={addProjectOpen} onClose={() => setAddProjectOpen(false)} />
    </>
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

function AddProjectModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const addProject = useUIStore((state) => state.addProject)
  const [name, setName] = useState('')
  const [path, setPath] = useState('')

  useEffect(() => {
    if (open) {
      setName('')
      setPath('')
    }
  }, [open])

  const submit = () => {
    if (!name.trim()) return
    addProject(name, path)
    onClose()
  }

  return (
    <Modal open={open} onClose={onClose} title="添加本地工作区" description="工作区只保存在本机。Harness 不会上传路径或文件。">
      <div className="form-field">
        <label htmlFor="project-name">名称</label>
        <input
          id="project-name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="例如 my-app"
          autoFocus
          onKeyDown={(event) => {
            if (event.key === 'Enter') submit()
          }}
        />
      </div>
      <div className="form-field">
        <label htmlFor="project-path">路径（可选）</label>
        <input
          id="project-path"
          value={path}
          onChange={(event) => setPath(event.target.value)}
          placeholder="G:\work\my-app"
          className="mono"
          onKeyDown={(event) => {
            if (event.key === 'Enter') submit()
          }}
        />
        <span className="form-hint">留空会自动使用 G:\work\&lt;名称&gt;。</span>
      </div>
      <div className="modal-actions">
        <button type="button" className="btn" onClick={onClose}>
          取消
        </button>
        <button type="button" className="btn btn-primary" onClick={submit} disabled={!name.trim()}>
          添加并新建会话
        </button>
      </div>
    </Modal>
  )
}
