import { useState } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { Icon } from '../ui/icons'
import { clearAllSessions } from './router'
import type { SurfaceDef, SurfaceRenderProps } from './surfaces'

/**
 * 清空全部会话的确认页。
 *
 * 这是破坏性操作：删除这台 home 下的全部会话记录（包括当前对话），不可恢复。
 * 有会话在运行时不允许确认；宿主也会拒绝。
 * @param props - 表面绑定。
 * @returns 确认页。
 */
function ClearSessionsSurface({ close }: SurfaceRenderProps) {
  const count = useUIStore((state) => state.sessions.length)
  const hasActive = useUIStore((state) => state.activeSessionId !== '')
  const busySession = useUIStore((state) => state.sessions.some(
    (session) => session.status === 'running' || session.status === 'waiting',
  ))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const clear = async (): Promise<void> => {
    if (busy || busySession) return
    setBusy(true)
    setError(undefined)
    try {
      const result = await clearAllSessions()
      close()
      useUIStore.getState().pushToast(
        result.removed === 0 ? '没有可清空的会话' : `已清空 ${result.removed} 个会话`,
        'success',
      )
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
      setBusy(false)
    }
  }

  return (
    <div className="clear-confirm">
      <div className="clear-confirm-icon" aria-hidden="true">
        <Icon name="trash" size={20} />
      </div>
      <h3 className="clear-confirm-title">清空所有会话？</h3>
      <p className="clear-confirm-body">
        {hasActive
          ? '会删除这台 home 下的全部会话记录，包括当前对话；不可恢复。'
          : '会删除这台 home 下的全部已保存会话记录；不可恢复。'}
        共 {count} 个会话。
      </p>
      {busySession ? (
        <p className="clear-confirm-note" data-tone="warning">
          有会话正在运行或等待审批，先停止它再清空。
        </p>
      ) : (
        <p className="clear-confirm-note">如果你只是想清理列表里的空会话，也一并删除。</p>
      )}
      {error === undefined ? null : (
        <p className="clear-confirm-error" role="alert">{error}</p>
      )}
      <div className="clear-confirm-actions">
        <button type="button" className="clear-btn" onClick={close} disabled={busy}>
          取消
        </button>
        <button
          type="button"
          className="clear-btn is-danger"
          onClick={() => void clear()}
          disabled={busy || busySession}
        >
          {busy ? '清空中…' : '清空会话'}
        </button>
      </div>
    </div>
  )
}

/** 清空会话的确认表面；hidden，由路由或会话面打开。 */
export const clearSessionsDef: SurfaceDef = {
  id: 'clear-sessions',
  title: '清空会话',
  kind: 'sheet',
  group: '系统',
  icon: 'trash',
  hidden: true,
  keywords: ['清空', '删除', '会话', 'clear', 'delete', 'sessions'],
  component: ClearSessionsSurface,
}
