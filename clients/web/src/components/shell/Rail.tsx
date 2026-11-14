import {
  BarChart3,
  Bell,
  Blocks,
  Command,
  FolderTree,
  HelpCircle,
  ListChecks,
  MessageSquare,
  Settings2,
} from 'lucide-react'
import { useUIStore } from '../../lib/store'
import { modKey } from '../../lib/platform'
import type { ViewId } from '../../types'
import { Logo } from '../ui/Logo'

const navItems: Array<{ id: ViewId; label: string; icon: typeof MessageSquare }> = [
  { id: 'chat', label: '会话', icon: MessageSquare },
  { id: 'files', label: '文件', icon: FolderTree },
  { id: 'tasks', label: '任务', icon: ListChecks },
  { id: 'insights', label: '用量', icon: BarChart3 },
  { id: 'extensions', label: '扩展', icon: Blocks },
]

export function Rail() {
  const view = useUIStore((state) => state.view)
  const setView = useUIStore((state) => state.setView)
  const unread = useUIStore((state) => state.notifications.filter((item) => !item.read).length)
  const setPaletteOpen = useUIStore((state) => state.setPaletteOpen)
  const setSettingsOpen = useUIStore((state) => state.setSettingsOpen)
  const setNotificationsOpen = useUIStore((state) => state.setNotificationsOpen)
  const notificationsOpen = useUIStore((state) => state.notificationsOpen)

  return (
    <nav className="rail" aria-label="主导航">
      <button
        type="button"
        className="rail-logo"
        onClick={() => setView('chat')}
        aria-label="Harness 首页"
      >
        <Logo size={32} />
      </button>

      <div className="rail-nav">
        {navItems.map((item) => {
          const Icon = item.icon
          return (
            <button
              type="button"
              key={item.id}
              className="rail-item"
              data-active={view === item.id}
              onClick={() => setView(item.id)}
              aria-label={item.label}
              aria-current={view === item.id ? 'page' : undefined}
            >
              <Icon size={18} strokeWidth={1.7} />
              <span className="rail-tip">{item.label}</span>
            </button>
          )
        })}
      </div>

      <div className="rail-bottom">
        <button
          type="button"
          className="rail-item"
          onClick={() => setPaletteOpen(true)}
          aria-label="命令面板"
        >
          <Command size={17} strokeWidth={1.7} />
          <span className="rail-tip">
            命令面板 <span className="mono">{modKey('K')}</span>
          </span>
        </button>
        <button
          type="button"
          className="rail-item"
          data-active={notificationsOpen}
          onClick={() => setNotificationsOpen(!notificationsOpen)}
          aria-label="通知"
        >
          <Bell size={17} strokeWidth={1.7} />
          {unread > 0 && <span className="rail-badge">{unread}</span>}
          <span className="rail-tip">通知</span>
        </button>
        <div className="rail-divider" />
        <button
          type="button"
          className="rail-item"
          onClick={() => setSettingsOpen(true, 'shortcuts')}
          aria-label="帮助与快捷键"
        >
          <HelpCircle size={17} strokeWidth={1.7} />
          <span className="rail-tip">帮助与快捷键</span>
        </button>
        <button
          type="button"
          className="rail-item"
          onClick={() => setSettingsOpen(true)}
          aria-label="设置"
        >
          <Settings2 size={17} strokeWidth={1.7} />
          <span className="rail-tip">
            设置 <span className="mono">{modKey(',')}</span>
          </span>
        </button>
        <button type="button" className="rail-avatar" aria-label="本地账户" title="本地账户 · 无云端同步">
          HX
        </button>
      </div>
    </nav>
  )
}
