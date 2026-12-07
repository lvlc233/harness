import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, RotateCcw, Workflow } from 'lucide-react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { clockTime } from '@new-harness/client-ui-core/format'
import type { ChatItem } from '@new-harness/client-ui-core/types'
import type { WorkbenchProjection } from '@new-harness/client-ui-core/workbench'
import { ChatSessions } from './ChatSessions'
import { MessageItem } from './MessageItem'
import { Composer } from './Composer'
import { EmptyState } from './EmptyState'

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

export function ChatView({ workbench }: { workbench: WorkbenchProjection }) {
  const sessions = useUIStore((state) => state.sessions)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const projects = useUIStore((state) => state.projects)
  const activeProjectId = useUIStore((state) => state.activeProjectId)
  const retryRun = useUIStore((state) => state.retryRun)
  const session = sessions.find((entry) => entry.id === activeSessionId)
  const project =
    projects.find((entry) => entry.id === session?.projectId) ??
    projects.find((entry) => entry.id === activeProjectId)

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

  const firstTs = session?.messages[0]?.ts ?? session?.createdAt ?? 0
  const showJump = Boolean(session) && !atBottom && (session?.messages.length ?? 0) > 2
  const lastError =
    session?.status === 'error'
      ? [...session.messages]
          .reverse()
          .find(
            (item): item is Extract<ChatItem, { kind: 'notice' }> =>
              item.kind === 'notice' && item.tone === 'error',
          )?.text
      : undefined
  const errorTitle = session?.lastEvent || lastError || '运行失败'

  return (
    <div className="chat-view">
      <div className="chat-layout">
        <ChatSessions />
        <div className="chat-main">
          {/* 顺序组织的阶段条：工具面只在带工具的阶段成立；当前阶段没有宿主事件，
              这里只标出哪些阶段带工具，不假装知道此刻在哪个阶段。 */}
          {workbench.phases.length > 0 && (
            <div className="mode-phases" role="status" aria-label="模式阶段">
              <span className="mode-phases-label">
                <Workflow size={11} />
                {workbench.mode}
              </span>
              {workbench.phases.map((phase, index) => (
                <span className="mode-phase" key={phase.id} data-tools={phase.tools}>
                  {index > 0 && <span className="mode-phase-arrow" aria-hidden="true">→</span>}
                  <span className="mode-phase-name">{phase.id}</span>
                  {phase.tools && <span className="mode-phase-tools">工具</span>}
                </span>
              ))}
            </div>
          )}
          <div className="chat-scroll" ref={scrollRef} onScroll={onScroll}>
            {session && session.messages.length > 0 ? (
              <div className="chat-inner">
                <div className="chat-date">
                  <span>{dayLabel(firstTs)}</span>
                  <i />
                  <span className="chat-date-project mono">工作区 · {project?.name}</span>
                  {session.mode !== undefined && (
                    <span className="chat-checkpoint mono">模式 · {session.mode}</span>
                  )}
                  {session.checkpoint && <span className="chat-checkpoint mono">{session.checkpoint}</span>}
                </div>
                {session.messages.map((item) => (
                  <MessageItem key={item.id} item={item} sessionStatus={session.status} tools={workbench.tools} />
                ))}
                {session.status === 'error' && (
                  <div className="run-error" role="alert">
                    <span className="run-error-icon">
                      <AlertTriangle size={13} />
                    </span>
                    <div className="run-error-body">
                      <b className="run-error-title">{errorTitle}</b>
                      {lastError && lastError !== errorTitle && <p className="run-error-detail">{lastError}</p>}
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm run-error-retry"
                      onClick={() => retryRun(session.id)}
                    >
                      <RotateCcw size={12} /> 重试
                    </button>
                  </div>
                )}
                <div className="chat-tail" />
              </div>
            ) : (
              // 没有选中会话（或会话还没有消息）时显示 hero：标题、建议卡、工作区选择与输入框。
              <EmptyState project={project} hero={!session} workbench={workbench} />
            )}
          </div>

          <Composer workbench={workbench} showJump={showJump} onJump={() => scrollToBottom('smooth')} />
        </div>
      </div>
    </div>
  )
}
