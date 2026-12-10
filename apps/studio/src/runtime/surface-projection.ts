import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import type { ChatItem } from '@new-harness/client-ui-core/types'
import type { SurfacePin } from '../surfaces/frame'
import { useSurfaces } from './surfaces'
import {
  INITIAL_PROJECTION,
  projectPanels,
  setPinned,
  type OpenSurface,
  type ProjectionState,
} from './projection'

/** 没有会话时的空消息表；保持同一个引用，避免投影被空数组新引用反复触发。 */
const NO_MESSAGES: readonly ChatItem[] = []

/** 运行投影对界面的接线：dock 里每个面板各自结算出来的钉住开关。 */
export interface SurfaceProjection {
  /**
   * 按面板 id 取它自己的钉住开关。
   * @param id - 面板 id。
   * @returns 该面板的钉住状态与切换动作。
   */
  pinOf(id: string): SurfacePin
}

/**
 * 把运行投影接到表面栈上。
 *
 * 每次会话快照或 dock 变化时跑一次纯函数投影，按面板逐条执行打开、更新与收起。
 * 钉住状态与各面板的收起计时都留在内存里；到点的收起再跑一次投影确认，中途
 * 钉住会撤销那次收起。
 * @returns 按面板 id 取钉住开关的函数。
 */
export function useSurfaceProjection(): SurfaceProjection {
  const surfaces = useSurfaces()
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const session = useUIStore((state) => state.sessions.find((entry) => entry.id === state.activeSessionId))
  const messages = session?.messages ?? NO_MESSAGES
  const status = session?.status ?? 'idle'
  const runId = session?.runId
  const panels = useMemo<readonly OpenSurface[]>(
    () => surfaces.panels.map((panel) => ({ id: panel.id, params: panel.params })),
    [surfaces.panels],
  )
  const [state, setState] = useState<ProjectionState>(INITIAL_PROJECTION)
  const stateRef = useRef(state)
  stateRef.current = state
  // 收起计时到点后自增，让投影带着新的 now 再跑一次。
  const [tick, setTick] = useState(0)

  useEffect(() => {
    const result = projectPanels(stateRef.current, {
      sessionId: activeSessionId,
      ...(runId === undefined ? {} : { runId }),
      status,
      messages,
      panels,
      now: Date.now(),
    })
    if (result.state !== stateRef.current) {
      stateRef.current = result.state
      setState(result.state)
    }
    for (const action of result.actions) {
      if (action.kind === 'close') {
        surfaces.closePanel(action.id)
      } else {
        // open 与 update 走同一入口：同一 id 再打开就是更新参数并提到最后。
        surfaces.open(action.id, { ...action.params }, { focus: false })
      }
    }
  }, [activeSessionId, runId, status, messages, panels, surfaces, tick])

  // 取所有面板里最早的收起时刻；到点后自增 tick，剩下的计划由下一轮重排。
  const closeAt = useMemo(() => {
    let earliest: number | undefined
    for (const panel of Object.values(state.panels)) {
      if (panel.closeAt === undefined) continue
      if (earliest === undefined || panel.closeAt < earliest) earliest = panel.closeAt
    }
    return earliest
  }, [state.panels])

  useEffect(() => {
    if (closeAt === undefined) return
    const timer = window.setTimeout(() => setTick((value) => value + 1), Math.max(0, closeAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [closeAt])

  const togglePin = useCallback((id: string) => {
    const now = Date.now()
    const current = stateRef.current
    const next = setPinned(current, id, !(current.panels[id]?.pinned ?? false), now)
    stateRef.current = next
    setState(next)
    // 取消钉住且运行早已结束：下一次投影立即看到过期的收起。
    setTick((value) => value + 1)
  }, [])

  const pinOf = useCallback((id: string): SurfacePin => ({
    pinned: state.panels[id]?.pinned ?? false,
    onToggle: () => togglePin(id),
  }), [state, togglePin])

  return { pinOf }
}
