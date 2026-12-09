import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type { SessionStatus } from '@new-harness/client-ui-core/types'

/** 判定“还贴着底部”的余量；小于它就继续跟随，大于它就算用户已经离开底部。 */
const FOLLOW_SLACK = 64

/** 滚动锚定的返回值。 */
export interface StickToBottom {
  /** 滚动视口（overflow: auto 的那个元素）。 */
  readonly viewportRef: RefObject<HTMLDivElement | null>
  /** 滚动内容：挂上即开始观察尺寸，卸载即断开观察。 */
  readonly contentRef: (node: HTMLDivElement | null) => void
  /** 当前是否跟随到底部；离开底部后为 false。 */
  readonly following: boolean
  /** 绑到视口的 onScroll。 */
  readonly onScroll: () => void
  /** 回到最新。 */
  readonly jumpToLatest: () => void
  /** 立即贴底（用于会话切换、发送后这类必须归位的时刻）。 */
  readonly stickNow: () => void
}

/**
 * 读当前是否允许平滑滚动；减少动效时不滚，直接归位。
 * @returns 允许平滑滚动时为 true。
 */
function motionAllowed(): boolean {
  return document.documentElement.dataset.motion !== 'reduced'
}

/**
 * 对话时间线的滚动策略：贴底才跟随、离开底部可回到最新、内容长高时保持贴底。
 *
 * 跟随状态放在 ref 里给滚动事件用，state 只负责让「回到最新」按钮显示/隐藏；
 * 每次内容或运行状态变化，只有仍贴底时才重设 `scrollTop`。
 * @param signal - 消息数组；变化即表示时间线内容变了。
 * @param sessionId - 当前会话 id；切换会话时强制归位。
 * @param status - 会话状态；运行结束时若仍贴底则归位。
 * @returns 视口与内容引用、跟随状态与跳底动作。
 */
export function useStickToBottom(
  signal: unknown,
  sessionId: string | undefined,
  status: SessionStatus | undefined,
): StickToBottom {
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const observerRef = useRef<ResizeObserver | null>(null)
  const followingRef = useRef(true)
  // 上一次归位的落点：滚动位置停在落点、底部却仍有间距，说明归位之后内容又长高了，不是用户上滚。
  const pinnedTopRef = useRef<number | null>(null)
  const [following, setFollowing] = useState(true)

  const scrollToEnd = useCallback(() => {
    const viewport = viewportRef.current
    if (viewport === null) return
    viewport.scrollTop = viewport.scrollHeight
    pinnedTopRef.current = viewport.scrollTop
  }, [])

  const jumpToLatest = useCallback(() => {
    const viewport = viewportRef.current
    if (viewport === null) return
    followingRef.current = true
    setFollowing(true)
    if (motionAllowed()) {
      viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'smooth' })
    } else {
      viewport.scrollTop = viewport.scrollHeight
    }
  }, [])

  const stickNow = useCallback(() => {
    followingRef.current = true
    setFollowing(true)
    scrollToEnd()
  }, [scrollToEnd])

  const onScroll = useCallback(() => {
    const viewport = viewportRef.current
    if (viewport === null) return
    const gap = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight
    const pinned = pinnedTopRef.current
    const next = gap < FOLLOW_SLACK || (pinned !== null && Math.abs(viewport.scrollTop - pinned) < FOLLOW_SLACK)
    if (next === followingRef.current) return
    followingRef.current = next
    setFollowing(next)
  }, [])

  // 内容长高（图片、代码块、展开工具卡、输入区撑开的底部留白）时，只有仍贴底才继续贴底。
  // 用回调 ref 观察：会话在组件挂载之后才出现，观察器要跟着真正的滚动内容挂上；
  // border-box 才看得到 padding 变化，只观察内容盒会漏掉输入区高度撑开的底部留白。
  const contentRef = useCallback((node: HTMLDivElement | null) => {
    observerRef.current?.disconnect()
    observerRef.current = null
    if (node === null) return
    const observer = new ResizeObserver(() => {
      if (followingRef.current) scrollToEnd()
    })
    observer.observe(node, { box: 'border-box' })
    observerRef.current = observer
  }, [scrollToEnd])

  // 窗口尺寸变化会改行宽与折行，贴底状态要重新对齐。
  useEffect(() => {
    const onResize = () => {
      if (followingRef.current) scrollToEnd()
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [scrollToEnd])

  // 切换会话：首屏直接回到最新。
  useEffect(() => {
    followingRef.current = true
    setFollowing(true)
    const frame = requestAnimationFrame(scrollToEnd)
    return () => cancelAnimationFrame(frame)
  }, [sessionId, scrollToEnd])

  // 内容与运行状态变化：仍贴底才跟随；运行结束时也归位。
  useEffect(() => {
    if (!followingRef.current) return
    const frame = requestAnimationFrame(scrollToEnd)
    return () => cancelAnimationFrame(frame)
  }, [signal, status, scrollToEnd])

  return { viewportRef, contentRef, following, onScroll, jumpToLatest, stickNow }
}
