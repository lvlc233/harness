import { useUIStore } from '@new-harness/client-ui-core/store'
import { useSurfaces } from '../runtime/surfaces'
import { Icon } from './icons'
import { modeDisplayName } from '../conversation/mode-name'

export interface SessionBarProps {
  /**
   * 左列已经承担标题、新建与命令中心时传 true。
   *
   * 此时会话条只留「当前方式」入口，避免两个入口都出现等于两个都没有。
   */
  readonly minimal?: boolean
}

/**
 * 会话条：有会话才出现的一条 58px 渐隐带；有 dock 插件时无会话也出现。
 *
 * 承担标题、运行中的小圆点与入口（当前方式、新建、命令中心）。dock 插件在此
 * 渲染常驻 chip——它来自表面注册表里带 `dock` 标记的项，删掉插件就一起消失。
 */
export function SessionBar({ minimal = false }: SessionBarProps) {
  const sessions = useUIStore((state) => state.sessions)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const session = sessions.find((entry) => entry.id === activeSessionId)
  const surfaces = useSurfaces()
  const dockDefs = surfaces.defs.filter((def) => def.dock !== undefined)

  // 无会话且没有 dock 插件时保持首屏极简；有 dock 插件时即使空态也要露出入口。
  if (session === undefined && dockDefs.length === 0) return null

  return (
    <header className="session-bar" aria-label="会话">
      {minimal || session === undefined ? null : (
        <span className="session-bar-heading">
          <span className="session-bar-title">{session.title === '' ? '未命名会话' : session.title}</span>
          {session.status === 'running' ? <span className="session-bar-running" role="status" aria-label="运行中" /> : null}
        </span>
      )}
      <div className="session-bar-actions">
        {dockDefs.map((def) => (
          <button
            key={def.id}
            type="button"
            className="dock-chip"
            title={`打开${def.dock?.label ?? def.title}`}
            aria-label={`打开${def.dock?.label ?? def.title}`}
            onClick={() => surfaces.open(def.id)}
          >
            <Icon name={def.dock?.icon ?? 'extensions'} size={16} />
            <span>{def.dock?.label ?? def.title}</span>
          </button>
        ))}
        {session === undefined ? null : (
          <>
            <button
              type="button"
              className="session-mode-chip"
              title="当前方式与切换"
              aria-label="当前方式与切换"
              onClick={() => surfaces.open('mode-info')}
            >
              <Icon name="branch" size={15} />
              <span>{session.mode === undefined ? '方式未记录' : modeDisplayName(session.mode)}</span>
              <Icon name="chevron-down" size={13} />
            </button>
            {session.runId !== undefined || session.status === 'running' || session.status === 'waiting' || session.messages.length > 0 ? (
              <button
                type="button"
                className="icon-button"
                title="查看运行轨迹"
                aria-label="查看运行轨迹"
                onClick={() => surfaces.open('trace')}
              >
                <Icon name="trace" size={17} />
              </button>
            ) : null}
          </>
        )}
        {minimal || session === undefined ? null : (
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
