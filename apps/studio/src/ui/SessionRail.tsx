import { useUIStore } from '@new-harness/client-ui-core/store'
import { useSurfaces } from '../runtime/surfaces'
import { Icon } from './icons'

/**
 * 相对时间：只给人类读的一个短标签，不参与事实判断。
 * @param value - 毫秒时间戳。
 * @returns “刚刚 / 12 分钟 / 3 小时 / 2 天”。
 */
function timeAgo(value: number): string {
  const delta = Date.now() - value
  if (delta < 60_000) return '刚刚'
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} 分钟前`
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)} 小时前`
  return `${Math.floor(delta / 86_400_000)} 天前`
}

/**
 * 会话左列：只在带工具面的方式、且确实有当前会话时出现。
 *
 * 标题、运行中圆点、相对时间与当前高亮都在这一列；顶部是新会话与命令中心
 * 的唯一入口，因此会话条不再重复它们。点一行切换会话。
 * @returns 会话左列。
 */
export function SessionRail() {
  const sessions = useUIStore((state) => state.sessions)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const activeProjectId = useUIStore((state) => state.activeProjectId)
  const setActiveSession = useUIStore((state) => state.setActiveSession)
  const createSession = useUIStore((state) => state.createSession)
  const surfaces = useSurfaces()

  const rows = sessions
    .filter((session) => session.projectId === activeProjectId)
    // 宿主每次启动都会建一个初始空会话；空会话不是历史，只有当前这一条或
    // 正在跑的那条值得出现。摘要尚未加载消息，不能把 messages=[] 当成空会话。
    // 旧宿主未返回 hasMessages 时宁可显示这条记录，也不藏起用户的历史。
    .filter((session) => (
      session.id === activeSessionId
      || session.messages.length > 0
      || session.hasMessages !== false
      || session.loadError !== undefined
      || session.status === 'running'
      || session.status === 'waiting'
    ))
    .slice()
    .sort((left, right) => Number(right.pinned) - Number(left.pinned) || right.updatedAt - left.updatedAt)

  return (
    <aside className="session-rail" aria-label="会话列表">
      <div className="session-rail-head">
        <button
          type="button"
          className="session-rail-new"
          title="新建会话"
          onClick={() => {
            createSession()
            window.dispatchEvent(new CustomEvent('studio:focus-composer'))
          }}
        >
          <Icon name="plus" size={14} />
          <span>新会话</span>
        </button>
        <button
          type="button"
          className="icon-button quiet"
          title="搜索全部会话"
          aria-label="搜索全部会话"
          onClick={() => surfaces.open('sessions')}
        >
          <Icon name="search" size={15} />
        </button>
        <button
          type="button"
          className="icon-button quiet"
          title="命令中心（⌘K）"
          aria-label="打开命令中心"
          onClick={() => surfaces.open('command-center')}
        >
          <Icon name="command" size={15} />
        </button>
      </div>
      <nav className="session-rail-list" aria-label="会话">
        {rows.map((session) => {
          const current = session.id === activeSessionId
          const running = session.status === 'running' || session.status === 'waiting'
          return (
            <button
              type="button"
              key={session.id}
              className="session-rail-row"
              data-active={current ? 'true' : undefined}
              aria-current={current ? 'true' : undefined}
              title={session.title === '' ? '未命名会话' : session.title}
              onClick={() => setActiveSession(session.id)}
            >
              <span className="session-rail-title">{session.title === '' ? '未命名会话' : session.title}</span>
              <span className="session-rail-meta">
                {running ? (
                  <span
                    className="session-rail-running"
                    data-waiting={session.status === 'waiting' ? 'true' : undefined}
                    role="status"
                    aria-label={session.status === 'waiting' ? '等待你处理' : '运行中'}
                  />
                ) : null}
                <span className="session-rail-time">{timeAgo(session.updatedAt)}</span>
              </span>
            </button>
          )
        })}
      </nav>
    </aside>
  )
}
