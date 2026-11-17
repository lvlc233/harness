import { useUIStore } from '../../lib/store'

export function StatusBar() {
  const sessions = useUIStore((state) => state.sessions)
  const id = useUIStore((state) => state.activeSessionId)
  const view = useUIStore((state) => state.view)
  const session = sessions.find((entry) => entry.id === id)
  const running = sessions.filter(
    (entry) => entry.realRunId && entry.status === 'running',
  ).length
  return (
    <footer className="statusbar">
      <span className="status-seg">Harness · 本地服务</span>
      <span className="status-seg">无 OS 沙箱</span>
      <span className="status-spacer" />
      <span className="status-seg">
        {view === 'chat' ? '真实运行' : '演示视图'}
      </span>
      {running > 0 && (
        <span className="status-seg">{running} 个会话运行中</span>
      )}
      {session?.realRunId && (
        <span className="status-seg">{session.model}</span>
      )}
      <span className="status-badge">LOCAL</span>
    </footer>
  )
}
