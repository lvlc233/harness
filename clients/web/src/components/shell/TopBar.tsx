import { useEffect, useRef, useState } from 'react'
import {
  Check,
  Download,
  GitBranch,
  GitFork,
  Loader2,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  Pin,
  Settings2,
  Share2,
  Terminal,
  Trash2,
} from 'lucide-react'
import { useUIStore } from '../../lib/store'
import { relativeTime } from '../../lib/format'
import { modKey } from '../../lib/platform'
import { Menu, MenuItem } from '../ui/Logo'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { Modal } from '../ui/Modal'
import { NotificationsPopover } from './NotificationsPopover'

const viewLabels: Record<string, string> = {
  chat: '会话',
  files: '文件',
  tasks: '任务',
  insights: '用量',
  extensions: '扩展',
}

export function TopBar() {
  const view = useUIStore((state) => state.view)
  const projects = useUIStore((state) => state.projects)
  const activeProjectId = useUIStore((state) => state.activeProjectId)
  const sessions = useUIStore((state) => state.sessions)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const jobs = useUIStore((state) => state.jobs)
  const renameSession = useUIStore((state) => state.renameSession)
  const togglePin = useUIStore((state) => state.togglePin)
  const forkSession = useUIStore((state) => state.forkSession)
  const exportSession = useUIStore((state) => state.exportSession)
  const deleteSession = useUIStore((state) => state.deleteSession)
  const toggleSidebar = useUIStore((state) => state.toggleSidebar)
  const sidebarOpen = useUIStore((state) => state.sidebarOpen)
  const toggleInspector = useUIStore((state) => state.toggleInspector)
  const inspectorOpen = useUIStore((state) => state.inspectorOpen)
  const setView = useUIStore((state) => state.setView)
  const setTerminalOpen = useUIStore((state) => state.setTerminalOpen)
  const terminalOpen = useUIStore((state) => state.terminalOpen)
  const setSettingsOpen = useUIStore((state) => state.setSettingsOpen)
  const pushToast = useUIStore((state) => state.pushToast)
  const createSession = useUIStore((state) => state.createSession)

  const project = projects.find((entry) => entry.id === activeProjectId) ?? projects[0]
  const session = sessions.find((entry) => entry.id === activeSessionId)
  const runningJobs = jobs.filter((job) => job.status === 'running').length

  const [editing, setEditing] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [moreOpen, setMoreOpen] = useState(false)
  const [forkOpen, setForkOpen] = useState(false)
  const [forkPrompt, setForkPrompt] = useState('')
  const [deleteOpen, setDeleteOpen] = useState(false)
  const titleInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (editing) titleInputRef.current?.select()
  }, [editing])

  if (!project || !session) return <header className="topbar" />

  const commitTitle = () => {
    const value = titleDraft.trim()
    if (value) renameSession(session.id, value)
    setEditing(false)
  }

  const commitFork = () => {
    const prompt = forkPrompt.trim()
    if (!prompt) return
    forkSession(session.id, prompt)
    setForkOpen(false)
    setForkPrompt('')
  }

  const share = async () => {
    const link = `harness://local/${session.id}`
    try {
      await navigator.clipboard.writeText(link)
      pushToast('本地会话链接已复制', 'success')
    } catch {
      pushToast('无法访问剪贴板，链接：' + link, 'warning')
    }
  }

  const pendingQuestion = session.messages.some(
    (item) => item.kind === 'question' && item.question.status === 'pending',
  )
  const statusChip =
    session.status === 'running'
      ? { label: '运行中', tone: 'info' as const }
      : session.status === 'waiting'
        ? { label: pendingQuestion ? '等待选择' : '等待批准', tone: 'warning' as const }
        : null

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          type="button"
          className="icon-btn"
          onClick={toggleSidebar}
          aria-label={sidebarOpen ? '收起会话栏' : '展开会话栏'}
          title={sidebarOpen ? '收起会话栏' : '展开会话栏'}
        >
          {sidebarOpen ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}
        </button>
        <div className="crumbs">
          <span className="crumb-project">
            <span className="crumb-dot" style={{ background: project.color }} />
            {project.name}
          </span>
          <span className="crumb-slash">/</span>
          {view !== 'chat' ? (
            <span className="thread-title static">{viewLabels[view]}</span>
          ) : editing ? (
            <input
              ref={titleInputRef}
              className="thread-title-input"
              value={titleDraft}
              onChange={(event) => setTitleDraft(event.target.value)}
              onBlur={commitTitle}
              onKeyDown={(event) => {
                if (event.key === 'Enter') commitTitle()
                if (event.key === 'Escape') setEditing(false)
              }}
            />
          ) : (
            <button
              type="button"
              className="thread-title"
              title={`${session.title} · 点击重命名`}
              onClick={() => {
                setTitleDraft(session.title)
                setEditing(true)
              }}
            >
              {session.title}
            </button>
          )}
          {view === 'chat' && statusChip && (
            <span className="chip status-chip" data-tone={statusChip.tone} style={{ height: 20 }}>
              <span className={session.status === 'running' ? 'dot pulse' : 'dot'} />
              {statusChip.label}
            </span>
          )}
          <button
            type="button"
            className="branch-chip"
            onClick={() => setView('files')}
            title="查看工作区变更"
          >
            <GitBranch size={11} />
            {project.branch}
            {session.changes.length > 0 && <span className="dirty" />}
          </button>
        </div>
      </div>

      <div className="topbar-right">
        <button
          type="button"
          className="tasks-pill"
          onClick={() => setView('tasks')}
          aria-label={runningJobs > 0 ? `${runningJobs} 个后台任务运行中` : '任务'}
        >
          {runningJobs > 0 ? <Loader2 size={11} className="spin" style={{ color: 'var(--info)' }} /> : null}
          {runningJobs > 0 && <b className="tasks-pill-count">{runningJobs} 运行</b>}
          <span>{runningJobs > 0 ? `${runningJobs} 个任务运行中` : '任务'}</span>
        </button>
        <NotificationsPopover />
        {view === 'chat' && (
          <>
            <span className="topbar-sep" />
            <button type="button" className="icon-btn share-btn" onClick={share} aria-label="复制会话链接">
              <Share2 size={15} />
            </button>
            <button
              type="button"
              className="icon-btn inspector-btn"
              data-active={inspectorOpen}
              onClick={toggleInspector}
              aria-label="切换运行面板"
            >
              <PanelRight size={16} />
            </button>
          </>
        )}
        <div className="menu-anchor">
          <button type="button" className="icon-btn" onClick={() => setMoreOpen((open) => !open)} aria-label="更多操作">
            <MoreHorizontal size={17} />
          </button>
          <Menu open={moreOpen} onClose={() => setMoreOpen(false)} width={214}>
            <MenuItem icon={<Settings2 size={14} />} onClick={() => {
              setSettingsOpen(true)
              setMoreOpen(false)
            }}>
              会话设置
            </MenuItem>
            <MenuItem icon={<Share2 size={14} />} onClick={() => {
              share()
              setMoreOpen(false)
            }}>
              复制会话链接
            </MenuItem>
            <MenuItem icon={<PanelRight size={14} />} onClick={() => {
              toggleInspector()
              setMoreOpen(false)
            }}>
              {inspectorOpen ? '关闭运行面板' : '打开运行面板'}
            </MenuItem>
            <MenuItem icon={<Terminal size={14} />} hint={modKey('`')} onClick={() => {
              setTerminalOpen(!terminalOpen)
              setMoreOpen(false)
            }}>
              {terminalOpen ? '关闭终端' : '打开终端'}
            </MenuItem>
            <div className="menu-sep" />
            <MenuItem icon={<Pin size={14} />} onClick={() => {
              togglePin(session.id)
              pushToast(session.pinned ? '已取消置顶' : '已置顶会话', 'info')
              setMoreOpen(false)
            }}>
              {session.pinned ? '取消置顶' : '置顶会话'}
            </MenuItem>
            <MenuItem icon={<GitFork size={14} />} onClick={() => {
              setForkPrompt('')
              setForkOpen(true)
              setMoreOpen(false)
            }}>
              从此处创建分支
            </MenuItem>
            <MenuItem icon={<Download size={14} />} onClick={() => {
              exportSession(session.id)
              setMoreOpen(false)
            }}>
              导出 Markdown
            </MenuItem>
            <MenuItem icon={<Check size={14} />} onClick={() => {
              createSession()
              setMoreOpen(false)
            }}>
              新建平行会话
            </MenuItem>
            <div className="menu-sep" />
            <MenuItem icon={<Trash2 size={14} />} danger onClick={() => {
              setMoreOpen(false)
              setDeleteOpen(true)
            }}>
              删除会话
            </MenuItem>
          </Menu>
        </div>
      </div>

      <Modal
        open={forkOpen}
        onClose={() => setForkOpen(false)}
        title="创建分支"
        description="填写新分支要执行的指令。原会话保持不变。"
      >
        <div className="form-field">
          <label htmlFor="topbar-fork-prompt">分支指令</label>
          <input
            id="topbar-fork-prompt"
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
          <button type="button" className="btn" onClick={() => setForkOpen(false)}>
            取消
          </button>
          <button type="button" className="btn btn-primary" onClick={commitFork} disabled={!forkPrompt.trim()}>
            创建分支
          </button>
        </div>
      </Modal>

      <ConfirmDialog
        open={deleteOpen}
        title="删除会话"
        description="会话将移入已删除，列表和刷新后都不再显示；运行记录仍保留。"
        confirmLabel="删除会话"
        onClose={() => setDeleteOpen(false)}
        onConfirm={() => {
          deleteSession(session.id)
          setDeleteOpen(false)
        }}
      >
        <div className="confirm-target">{session.title}</div>
        <p className="confirm-note">运行中或等待响应的会话会被服务拒绝删除，请先停止运行。</p>
      </ConfirmDialog>
    </header>
  )
}
