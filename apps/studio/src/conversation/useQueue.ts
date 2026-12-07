import { useCallback, useEffect, useRef, useState } from 'react'
import {
  listHarnessQueue,
  removeHarnessQueued,
  type HarnessQueuedMessage,
} from '@new-harness/client-ui-core/harness-runtime'
import { useUIStore } from '@new-harness/client-ui-core/store'

/** 排队列表的轮询间隔：只在有运行中的轮次时轮询。 */
const QUEUE_POLL_MS = 1500

/** 输入区上方的排队区状态。 */
export interface StudioQueue {
  /** 尚未执行的排队消息，按入队顺序。 */
  readonly entries: readonly HarnessQueuedMessage[]
  /** 最近一次读取失败的原因；成功后清空。 */
  readonly error?: string
  /** 重新读取一次。 */
  readonly refresh: () => Promise<void>
  /** 删除一条尚未投递的排队消息。 */
  readonly remove: (id: string) => Promise<void>
}

/**
 * 读当前会话的排队消息：运行中每 1.5 秒拉一次，其余时候只在需要时刷新。
 *
 * 队列是宿主进程内的内存状态，没有事件推送；这里不猜测，读到的就是宿主的
 * 原样列表。删除失败只提示服务端原文，不从本地列表里自己删掉。
 * @param sessionId - 当前会话 id；空态为 undefined。
 * @param active - 是否有运行中的轮次（决定是否轮询）。
 * @returns 排队条目、读取错误与刷新/删除动作。
 */
export function useQueue(sessionId: string | undefined, active: boolean): StudioQueue {
  const [entries, setEntries] = useState<readonly HarnessQueuedMessage[]>([])
  const [error, setError] = useState<string | undefined>(undefined)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const refresh = useCallback(async () => {
    if (sessionId === undefined) {
      setEntries([])
      setError(undefined)
      return
    }
    try {
      const list = await listHarnessQueue(sessionId)
      if (!aliveRef.current) return
      setEntries(list)
      setError(undefined)
    } catch (failure) {
      if (!aliveRef.current) return
      const message = failure instanceof Error ? failure.message : String(failure)
      // 同一会话还在结束上一轮时，宿主对读队列也会回 409 busy；
      // 这不是排队数据损坏，换一句人能读的话，其余错误仍给服务端原文。
      setError(/agent is busy/i.test(message) ? '上一轮还在结束，排队列表暂不可读。' : message)
    }
  }, [sessionId])

  useEffect(() => {
    setEntries([])
    setError(undefined)
    if (sessionId === undefined) return
    void refresh()
    if (!active) return
    const timer = window.setInterval(() => {
      void refresh()
    }, QUEUE_POLL_MS)
    return () => window.clearInterval(timer)
  }, [sessionId, active, refresh])

  const remove = useCallback(async (id: string) => {
    if (sessionId === undefined) return
    try {
      await removeHarnessQueued(sessionId, id)
      await refresh()
    } catch (failure) {
      useUIStore.getState().pushToast(
        `无法移除排队消息：${failure instanceof Error ? failure.message : String(failure)}`,
        'error',
      )
    }
  }, [sessionId, refresh])

  return { entries, ...(error === undefined ? {} : { error }), refresh, remove }
}
