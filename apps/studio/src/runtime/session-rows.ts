import { relativeTime, statusLabel } from '@new-harness/client-ui-core/format'
import { useUIStore } from '@new-harness/client-ui-core/store'

/** 会话是否在册只看宿主目录，消息按需载入，不参与筛选。 */
export function useSessionRows() {
  const sessions = useUIStore((state) => state.sessions)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const counts = new Map<string, number>()
  for (const { title } of sessions) counts.set(title, (counts.get(title) ?? 0) + 1)
  return [...sessions]
    .sort((left, right) => right.updatedAt - left.updatedAt)
    .map(({ id, title, updatedAt, status, loadError }) => ({
      id,
      title: title === '' ? '未命名会话' : title,
      sameTitle: counts.get(title)! > 1,
      current: id === activeSessionId,
      time: relativeTime(updatedAt),
      busy: status === 'running' || status === 'waiting',
      status: loadError !== undefined ? '打不开' : status === 'idle' ? undefined : statusLabel(status),
      loadError,
    }))
}

export type SessionRowData = ReturnType<typeof useSessionRows>[number]
