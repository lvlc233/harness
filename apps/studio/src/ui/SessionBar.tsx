import { useUIStore } from '@new-harness/client-ui-core/store'
import { useSurfaces } from '../runtime/surfaces'
import { Icon } from './icons'

export interface SessionBarProps {
  /**
   * 左列已经承担标题、新建与命令中心时传 true。
   *
   * 此时会话条只留「当前方式」入口，避免两个入口都出现等于两个都没有。
   */
  readonly minimal?: boolean
}

/**
 * 会话条：有会话才出现的一条 58px 渐隐带。
 *
 * 只承担标题、运行中的小圆点与两个入口（新会话、命令中心）；模式不常驻，
 * 需要核对时从对话里问，或按 ⌘I 打开“当前方式”。
 */
export function SessionBar({ minimal = false }: SessionBarProps) {
  const sessions = useUIStore((state) => state.sessions)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const session = sessions.find((entry) => entry.id === activeSessionId)
  const surfaces = useSurfaces()

  if (session === undefined) return null

  return (
    <header className="session-bar" aria-label="会话">
      {minimal ? null : (
        <span className="session-bar-heading">
          <span className="session-bar-title">{session.title === '' ? '未命名会话' : session.title}</span>
          {session.status === 'running' ? <span className="session-bar-running" role="status" aria-label="运行中" /> : null}
        </span>
      )}
      <div className="session-bar-actions">
        <button
          type="button"
          className="icon-button"
          title="当前方式与切换（⌘I）"
          aria-label="当前方式与切换"
          onClick={() => surfaces.open('mode-info')}
        >
          <Icon name="info" size={17} />
        </button>
        {minimal ? null : (
          <>
            <button
              type="button"
              className="icon-button"
              title="新建会话"
              aria-label="新建会话"
              onClick={() => {
                useUIStore.getState().createSession()
                window.dispatchEvent(new CustomEvent('studio:focus-composer'))
              }}
            >
              <Icon name="plus" size={17} />
            </button>
            <button
              type="button"
              className="icon-button"
              title="命令中心（⌘K）"
              aria-label="打开命令中心"
              onClick={() => surfaces.open('command-center')}
            >
              <Icon name="search" size={17} />
            </button>
          </>
        )}
      </div>
    </header>
  )
}
