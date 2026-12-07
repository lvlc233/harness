import { useEffect, useRef, useState } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { Icon } from '../ui/icons'
import { clearAllSessions } from '../runtime/router'

/** 内联清空确认的属性。 */
export interface ClearConfirmRowProps {
  /** 收起这一行并把焦点还给输入框（保留 / 没有可清空的会话时）。 */
  readonly onKeep: () => void
}

/**
 * 输入区上方的一行清空确认：写清对象、数量与不可恢复，只给两个词。
 *
 * 这行不是纸页：它紧贴输入区，默认焦点在「保留」，Enter 只对这一行生效
 * （按钮自己接键）。默认焦点在保留，确认才动会话。运行中的会话会让宿主拒绝
 * 清空，所以先说明原因并禁用确认，不置灰了事。清空失败原样显示，不假装成功。
 * @param props - 收起回调。
 * @returns 确认行。
 */
export function ClearConfirmRow({ onKeep }: ClearConfirmRowProps) {
  // 数量取召唤那一刻的会话数：清空成功后会话列表先变空，确认句里的数字不能跟着变成 0。
  const [count] = useState(() => useUIStore.getState().sessions.length)
  const busySession = useUIStore((state) => state.sessions.some(
    (session) => session.status === 'running' || session.status === 'waiting',
  ))
  const setComposerDraft = useUIStore((state) => state.setComposerDraft)
  const pushToast = useUIStore((state) => state.pushToast)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const keepRef = useRef<HTMLButtonElement>(null)

  // 默认焦点在「保留」：敲回车不会误清空。
  useEffect(() => {
    keepRef.current?.focus({ preventScroll: true })
  }, [])

  const clear = async (): Promise<void> => {
    if (busy || busySession) return
    setBusy(true)
    setError(undefined)
    try {
      const result = await clearAllSessions()
      setComposerDraft('')
      pushToast(
        result.removed === 0 ? '没有可清空的会话' : `已清空 ${result.removed} 个会话`,
        'success',
      )
      onKeep()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
      setBusy(false)
    }
  }

  // 清空进行中会话列表会先被清空，这时不能把行换成“没有可清空的会话”。
  if (count === 0 && !busy) {
    return (
      <div className="dock-confirm" role="group" aria-label="清空会话确认">
        <p className="dock-confirm-text">现在没有可清空的会话。</p>
        <div className="dock-confirm-actions">
          <button type="button" className="dock-confirm-btn" onClick={onKeep}>
            好
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="dock-confirm" role="group" aria-label="清空会话确认">
      <p className="dock-confirm-text">
        将删除全部 {count} 个会话，不可恢复。
      </p>
      {busySession ? (
        <p className="dock-confirm-note" data-tone="warning">
          <Icon name="alert" size={12} />
          <span>有会话正在运行，先停下来再清空。</span>
        </p>
      ) : null}
      {error === undefined ? null : (
        <p className="dock-confirm-error" role="alert">没清成：{error}</p>
      )}
      <div className="dock-confirm-actions">
        <button ref={keepRef} type="button" className="dock-confirm-btn" onClick={onKeep}>
          保留
        </button>
        <button
          type="button"
          className="dock-confirm-btn is-danger"
          disabled={busy || busySession}
          onClick={() => void clear()}
        >
          {busy ? '清空中…' : '清空'}
        </button>
      </div>
    </div>
  )
}
