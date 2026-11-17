import { useCallback, useEffect, useRef, useState } from 'react'
import { Info, X } from 'lucide-react'
import { useUIStore } from '../../lib/store'
import { clockTime } from '../../lib/format'
import { MessageItem } from './MessageItem'
import { Composer } from './Composer'
import { EmptyState } from './EmptyState'
import { HarnessRunModal } from './HarnessRunModal'

function dayLabel(ts: number) {
  const date = new Date(ts)
  const now = new Date()
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000)
  const prefix =
    date.toDateString() === now.toDateString()
      ? '今天'
      : date.toDateString() === yesterday.toDateString()
        ? '昨天'
        : `${date.getMonth() + 1} 月 ${date.getDate()} 日`
  return `${prefix} · ${clockTime(ts)}`
}

export function ChatView() {
  const sessions = useUIStore((state) => state.sessions)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const projects = useUIStore((state) => state.projects)
  const session = sessions.find((entry) => entry.id === activeSessionId)
  const [bannerHidden, setBannerHidden] = useState(false)
  const [liveOpen, setLiveOpen] = useState(false)
  const closeLive = useCallback(() => setLiveOpen(false), [])
  const project = projects.find((entry) => entry.id === session?.projectId)

  const scrollRef = useRef<HTMLDivElement>(null)
  const lastLengthRef = useRef(0)
  const atBottomRef = useRef(true)
  const [atBottom, setAtBottom] = useState(true)

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const frame = requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight
      atBottomRef.current = true
      setAtBottom(true)
    })
    lastLengthRef.current = session?.messages.length ?? 0
    return () => cancelAnimationFrame(frame)
  }, [activeSessionId])

  useEffect(() => {
    if (!session) return
    const grew = session.messages.length > lastLengthRef.current
    lastLengthRef.current = session.messages.length
    if (!grew) return
    const last = session.messages[session.messages.length - 1]
    if (last?.kind === 'user' || atBottomRef.current) {
      requestAnimationFrame(() => scrollToBottom('smooth'))
    }
  }, [session?.messages.length])

  // Keep the tail visible while an assistant message streams longer than the
  // viewport, but never fight the user once they scroll up.
  useEffect(() => {
    if (!session || !atBottomRef.current) return
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [session?.messages])

  const scrollToBottom = (behavior: ScrollBehavior = 'smooth') => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTo({ top: el.scrollHeight, behavior })
    atBottomRef.current = true
    setAtBottom(true)
  }

  const onScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    const bottom = distance < 90
    atBottomRef.current = bottom
    setAtBottom(bottom)
  }

  if (!session) {
    return (
      <div className="chat-view">
        <div className="harness-live-entry">
          <button type="button" className="btn btn-sm" onClick={() => setLiveOpen(true)}>本地 Harness 运行</button>
        </div>
        <HarnessRunModal open={liveOpen} onClose={closeLive} />
        <div className="empty-state">
          <h1>没有打开的会话</h1>
          <p className="empty-sub">从左侧新建一个会话开始。</p>
        </div>
      </div>
    )
  }

  const firstTs = session.messages[0]?.ts ?? session.createdAt
  const showJump = !atBottom && session.messages.length > 2

  return (
    <div className="chat-view">
      <div className="harness-live-entry">
        <button type="button" className="btn btn-sm" onClick={() => setLiveOpen(true)}>本地 Harness 运行</button>
      </div>
      <HarnessRunModal open={liveOpen} onClose={closeLive} />
      {!bannerHidden && session.messages.length > 0 && (
        <div className="demo-banner" role="note">
          <Info size={12} />
          <span>演示运行时 · 回复、工具与审批结果为预置内容</span>
          <button
            type="button"
            className="demo-close"
            aria-label="关闭演示提示"
            onClick={() => setBannerHidden(true)}
          >
            <X size={12} />
          </button>
        </div>
      )}
      <div className="chat-scroll" ref={scrollRef} onScroll={onScroll}>
        {session.messages.length === 0 ? (
          <EmptyState project={project} />
        ) : (
          <div className="chat-inner">
            <div className="chat-date">
              <span>{dayLabel(firstTs)}</span>
              <i />
              <span className="chat-date-project mono">工作区 · {project?.name}</span>
              {session.checkpoint && <span className="chat-checkpoint mono">{session.checkpoint}</span>}
            </div>
            {session.messages.map((item) => (
              <MessageItem key={item.id} item={item} sessionStatus={session.status} />
            ))}
            {session.status === 'running' && (
              <div className="working-line">
                <span className="working-dots">
                  <i />
                  <i />
                  <i />
                </span>
                <span>Harness 正在工作</span>
                <span className="muted">· 工具调用会实时出现在上方</span>
              </div>
            )}
            <div className="chat-tail" />
          </div>
        )}
      </div>

      <Composer showJump={showJump} onJump={() => scrollToBottom('smooth')} />
    </div>
  )
}
