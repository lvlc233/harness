import { useUIStore } from '@new-harness/client-ui-core/store'
import { useSurfaces } from '../runtime/surfaces'
import { Icon } from './icons'
import { useSessionRows } from '../runtime/session-rows'
import { SessionRow } from './SessionRow'

/** 在带工具面的方式下显示会话目录，共用会话面板的行与操作。 */
export function SessionRail() {
  const rows = useSessionRows()
  const sessionsError = useUIStore((state) => state.sessionsError)
  const createSession = useUIStore((state) => state.createSession)
  const surfaces = useSurfaces()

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
          title="命令中心（⌘K）"
          aria-label="打开命令中心"
          onClick={() => surfaces.open('command-center')}
        >
          <Icon name="command" size={15} />
        </button>
      </div>
      <nav className="session-rail-list" aria-label="会话">
        {sessionsError !== undefined && <p className="sf-row-error" role="alert">{sessionsError}</p>}
        {rows.map((row) => <SessionRow key={row.id} row={row} />)}
      </nav>
    </aside>
  )
}
