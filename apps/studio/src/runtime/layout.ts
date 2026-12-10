import { useEffect, useState } from 'react'

/** 会话左列需要的窗口宽度；窄于它时左列收起，会话条恢复完整入口。 */
export const RAIL_MIN_WIDTH = 1025

/**
 * 当前窗口是否宽到能放会话左列。
 *
 * 左列的显示与会话条是否让出入口必须同时切换，否则会出现“左列没了、标题和
 * 新建也不见了”的空顶栏，所以断点放在这里由两边共用。
 * @returns 宽度达到 `RAIL_MIN_WIDTH` 时为 true。
 */
export function useSessionRailLayout(): boolean {
  const [wide, setWide] = useState(() => window.innerWidth >= RAIL_MIN_WIDTH)

  useEffect(() => {
    const query = window.matchMedia(`(min-width: ${RAIL_MIN_WIDTH}px)`)
    const apply = () => setWide(query.matches)
    apply()
    query.addEventListener('change', apply)
    return () => query.removeEventListener('change', apply)
  }, [])

  return wide
}
