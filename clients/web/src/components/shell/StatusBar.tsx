import { Cpu, ShieldAlert } from 'lucide-react'
import { useUIStore } from '../../lib/store'
import { compactNumber } from '../../lib/format'

export function StatusBar() {
  const projects = useUIStore((state) => state.projects)
  const activeProjectId = useUIStore((state) => state.activeProjectId)
  const sessions = useUIStore((state) => state.sessions)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const jobs = useUIStore((state) => state.jobs)
  const models = useUIStore((state) => state.models)
  const showUsage = useUIStore((state) => state.preferences.showUsage)
  const setView = useUIStore((state) => state.setView)
  const setSettingsOpen = useUIStore((state) => state.setSettingsOpen)
  const setInspectorTab = useUIStore((state) => state.setInspectorTab)

  const project = projects.find((entry) => entry.id === activeProjectId)
  const session = sessions.find((entry) => entry.id === activeSessionId)
  const running = jobs.filter((job) => job.status === 'running').length
  const model = models.find((entry) => entry.id === session?.model)
  const contextPercent = session ? Math.round((session.contextUsed / session.contextWindow) * 100) : 0
  const tokens = session ? session.tokens.input + session.tokens.output : 0

  return (
    <footer className="statusbar">
      <span className="status-seg status-hide-sm status-hide-md" title="Harness 0.1.0 · 本地运行">
        <span className="live" />
        <b>harness</b>
        <span>0.1.0</span>
      </span>
      <span className="status-seg status-hide-sm status-hide-md">
        <span className="mono">{project?.branch}</span>
      </span>
      <button
        type="button"
        className="status-seg status-hide-sm status-hide-md"
        title="本地执行，没有操作系统沙箱。命令以当前用户权限运行。"
        onClick={() => setSettingsOpen(true, 'permissions')}
      >
        <ShieldAlert size={10} style={{ color: 'var(--warning)' }} />
        无 OS 沙箱
      </button>

      <span className="status-spacer" />

      <button type="button" className="status-seg" onClick={() => setView('tasks')}>
        <span className={running > 0 ? 'live run' : 'live'} />
        {running > 0 ? `${running} 个后台任务` : '后台空闲'}
      </button>

      <span
        className="status-seg status-hide-sm"
        title="UI 原型：运行动画与数据由本地演示驱动，未连接模型。"
        style={{ cursor: 'help' }}
      >
        演示运行
      </span>

      <button
        type="button"
        className="status-seg status-hide-sm"
        title={model ? `${model.provider} · ${compactNumber(model.context)} 上下文` : '模型'}
        onClick={() => setSettingsOpen(true, 'models')}
      >
        <Cpu size={10} />
        {model?.name ?? '模型'}
      </button>

      {showUsage && (
        <button
          type="button"
          className="status-seg"
          title="上下文占用"
          onClick={() => {
            setInspectorTab('context')
          }}
        >
          ctx <b>{contextPercent}%</b>
        </button>
      )}

      {showUsage && (
        <span className="status-seg status-hide-sm" title="本轮输入 / 输出 token；不是上下文占用">
          本轮 <b>{compactNumber(tokens)}</b> tok
        </span>
      )}

      <span className="status-badge">LOCAL</span>
    </footer>
  )
}
