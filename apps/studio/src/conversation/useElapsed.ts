import { useEffect, useState } from 'react'

/**
 * 运行中的已用时间：只在运行中每秒走一次，停下后不再计时。
 * @param startedAt - 本轮开始时间（epoch 毫秒）；没有运行时为 undefined。
 * @param active - 是否仍在运行。
 * @returns 已用毫秒数；不在运行时为 undefined。
 */
export function useElapsed(startedAt: number | undefined, active: boolean): number | undefined {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!active || startedAt === undefined) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active, startedAt])

  if (!active || startedAt === undefined) return undefined
  return Math.max(0, now - startedAt)
}
