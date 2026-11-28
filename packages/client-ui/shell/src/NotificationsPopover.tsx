import { useEffect, useRef } from 'react'
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  GitBranch,
  Info,
  ShieldAlert,
} from 'lucide-react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { relativeTime } from '@new-harness/client-ui-core/format'

export function NotificationsPopover() {
  const open = useUIStore((state) => state.notificationsOpen)
  const setOpen = useUIStore((state) => state.setNotificationsOpen)
  const notifications = useUIStore((state) => state.notifications)
  const markAllRead = useUIStore((state) => state.markAllRead)
  const markNotificationRead = useUIStore((state) => state.markNotificationRead)
  const setActiveSession = useUIStore((state) => state.setActiveSession)
  const unread = notifications.filter((item) => !item.read).length
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, setOpen])

  return (
    <div className="notif-anchor" ref={ref}>
      <button
        type="button"
        className="icon-btn"
        data-active={open}
        onClick={() => setOpen(!open)}
        aria-label={`通知${unread > 0 ? `，${unread} 条未读` : ''}`}
      >
        <Bell size={16} />
        {unread > 0 && <span className="notif-count">{unread > 9 ? '9+' : unread}</span>}
      </button>
      {open && (
        <div className="notif-pop">
          <div className="notif-head">
            <h3>
              通知 {unread > 0 && <span className="muted" style={{ fontWeight: 400 }}>· {unread} 未读</span>}
            </h3>
            <button type="button" onClick={markAllRead}>
              全部已读
            </button>
          </div>
          <div className="notif-list">
            {notifications.length === 0 && (
              <div className="session-empty">没有通知。</div>
            )}
            {notifications.map((item) => {
              const Icon =
                item.tone === 'success'
                  ? CheckCircle2
                  : item.tone === 'warning'
                    ? ShieldAlert
                    : item.tone === 'error'
                      ? AlertTriangle
                      : item.tone === 'info'
                        ? Info
                        : GitBranch
              return (
                <button
                  type="button"
                  className="notif-item"
                  data-unread={!item.read}
                  key={item.id}
                  onClick={() => {
                    markNotificationRead(item.id)
                    if (item.sessionId) setActiveSession(item.sessionId)
                    setOpen(false)
                  }}
                >
                  <span className="notif-glyph" data-tone={item.tone}>
                    <Icon size={14} />
                  </span>
                  <span className="notif-body">
                    <span className="notif-title">
                      {!item.read && <span className="unread" />}
                      {item.title}
                    </span>
                    <span className="notif-detail">{item.detail}</span>
                  </span>
                  <span className="notif-time">{relativeTime(item.ts)}</span>
                </button>
              )
            })}
          </div>
          <div className="notif-foot">
            审批、后台任务与连接状态会出现在这里
          </div>
        </div>
      )}
    </div>
  )
}
