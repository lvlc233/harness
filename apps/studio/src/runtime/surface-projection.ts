import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import type { ChatItem } from '@new-harness/client-ui-core/types'
import type { SurfacePin } from '../surfaces/frame'
import { useSurfaces } from './surfaces'
import {
  FILE_SURFACE_ID,
  INITIAL_PROJECTION,
  projectSurface,
  setPinned,
  type OpenSurface,
  type ProjectionState,
} from './projection'

/** 没有会话时的空消息表；保持同一个引用，避免投影被空数组新引用反复触发。 */
const NO_MESSAGES: readonly ChatItem[] = []

/** 文件投影对界面的接线：面板叉钉状态与切换动作。 */
export interface SurfaceProjection {
  /** 当前面板头要渲染的钉住开关；投影不管理的面板为 undefined。 */
  readonly pin?: SurfacePin
}

/**
 * 把运行投影接到表面栈上。
 *
 * 每次会话快照变化时跑一次纯函数投影，然后只做三件事：打开、关闭、或复用
 * 当前表面。钉住状态与收起计时都留在内存里；到点的收起再跑一次投影确认，
 * 中途钉住会撤销这次收起。
 * @returns 面板头的钉住开关。
 */
export function useSurfaceProjection(): SurfaceProjection {
  const surfaces = useSurfaces()
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const session = useUIStore((state) => state.sessions.find((entry) => entry.id === state.activeSessionId))
  const messages = session?.messages ?? NO_MESSAGES
  const status = session?.status ?? 'idle'
  const runId = session?.runId
  const surface = useMemo<OpenSurface | null>(() => (
    surfaces.activeId === undefined
      ? null
      : { id: surfaces.activeId, params: surfaces.activeParams ?? {} }
  ), [surfaces.activeId, surfaces.activeParams])
  const [state, setState] = useState<ProjectionState>(INITIAL_PROJECTION)
  const stateRef = useRef(state)
  stateRef.current = state
  // 收起计时到点后自增，让投影带着新的 now 再跑一次。
  const [tick, setTick] = useState(0)

  useEffect(() => {
    const result = projectSurface(stateRef.current, {
      sessionId: activeSessionId,
      ...(runId === undefined ? {} : { runId }),
      status,
      messages,
      surface,
      now: Date.now(),
    })
    if (result.state !== stateRef.current) {
      stateRef.current = result.state
      setState(result.state)
    }
    if (result.action.kind === 'open') {
      surfaces.open(result.action.surface.id, { ...result.action.surface.params }, { focus: false })
    } else if (result.action.kind === 'close') {
      surfaces.close()
    }
  }, [activeSessionId, runId, status, messages, surface, surfaces, tick])

  const closeAt = state.closeAt
  useEffect(() => {
    if (closeAt === undefined) return
    const timer = window.setTimeout(() => setTick((value) => value + 1), Math.max(0, closeAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [closeAt])

  const togglePin = useCallback(() => {
    const now = Date.now()
    const next = setPinned(stateRef.current, !stateRef.current.pinned, now)
    stateRef.current = next
    setState(next)
    // 取消钉住且运行早已结束：下一次投影立即收起。
    setTick((value) => value + 1)
  }, [])

  const managed = surfaces.activeId === FILE_SURFACE_ID
  return {
    ...(managed
      ? { pin: { pinned: state.pinned, onToggle: togglePin } }
      : {}),
  }
}
