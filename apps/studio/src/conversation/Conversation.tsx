import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { Icon } from '../ui/icons'
import { Composer } from './Composer'
import { Hero } from './Hero'
import { RunStatus, Timeline } from './Timeline'
import { useStickToBottom } from './useStickToBottom'

/**
 * 对话根：空态是 Hero，有会话时是「时间线 + 底部输入区」。
 *
 * 滚动内容从输入区后面经过，用底部渐隐遮罩收边；输入区高度变化时同步滚动内容
 * 的底部留白，避免最后一条消息被遮住。只在贴底时跟随新内容，离开底部后由
 * 「回到最新」按需归位。
 * @returns 对话画面。
 */
export function Conversation() {
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const session = useUIStore((state) => state.sessions.find((entry) => entry.id === state.activeSessionId))
  const stick = useStickToBottom(session?.messages, activeSessionId, session?.status)

  const dockRef = useRef<HTMLDivElement>(null)
  const [dockHeight, setDockHeight] = useState(200)
  const empty = session === undefined

  useEffect(() => {
    const element = dockRef.current
    if (element === null) return
    const observer = new ResizeObserver(() => setDockHeight(element.offsetHeight))
    observer.observe(element)
    setDockHeight(element.offsetHeight)
    return () => observer.disconnect()
  }, [empty])

  if (session === undefined) return <Hero />

  return (
    <div className="conversation" style={{ '--dock-h': `${dockHeight}px` } as CSSProperties}>
      <div className="conversation-scroll" ref={stick.viewportRef} onScroll={stick.onScroll}>
        <div className="conversation-content" ref={stick.contentRef}>
          <Timeline items={session.messages} />
          <RunStatus status={session.status} startedAt={session.runStartedAt} />
        </div>
      </div>
      {stick.following ? null : (
        <button type="button" className="jump-latest" onClick={stick.jumpToLatest}>
          <Icon name="chevron-down" size={14} />
          <span>回到最新</span>
        </button>
      )}
      <div className="conversation-dock" ref={dockRef}>
        <Composer onSend={stick.stickNow} />
      </div>
    </div>
  )
}
