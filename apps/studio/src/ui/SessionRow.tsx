import { useRef, useState, type ReactNode } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import type { SessionRowData } from '../runtime/session-rows'
import { errorText } from '../surfaces/content/shared'
import { Icon } from './icons'

interface SessionRowProps {
  row: SessionRowData
  onOpen?: () => void
  actions?: ReactNode
  children?: ReactNode
}

/** 两处目录共用一行，确认绑定会话 id，重排和同名都不会改变删除目标。 */
export function SessionRow({ row, onOpen, actions, children }: SessionRowProps) {
  const [confirm, setConfirm] = useState<{ busy: boolean; error?: string }>()
  const trigger = useRef<HTMLButtonElement>(null)
  const target = `${row.title}（${row.id}）`

  const cancel = () => {
    setConfirm(undefined)
    trigger.current?.focus()
  }
  const remove = async () => {
    setConfirm({ busy: true })
    const before = useUIStore.getState()
    try {
      await before.deleteSession(row.id)
    } catch (error) {
      const conflict = error instanceof Error && 'status' in error && error.status === 409
      setConfirm({ busy: false, error: conflict
        ? '会话正在运行或被其他进程占用。请先结束运行或关闭占用它的进程。'
        : errorText(error) })
      return
    }
    const { sessions, pushToast } = useUIStore.getState()
    const replaced = before.sessions.length === 1 && sessions.length === 1 && sessions[0].id !== row.id
    pushToast(replaced
      ? `已删除 ${target}。列表里的「${sessions[0].title}」是另一条会话。`
      : `已删除 ${row.sameTitle ? target : '「' + row.title + '」'}`, 'success')
  }

  return (
    <div className="session-entry" data-current={row.current}>
      <div className="sf-row">
        <button
          type="button"
          className="sf-row-hit"
          aria-current={row.current ? 'true' : undefined}
          title={target}
          onClick={() => {
            useUIStore.getState().setActiveSession(row.id)
            onOpen?.()
          }}
        >
          <span className="sf-row-body">
            <span className="sf-row-title">{row.title}</span>
            <span className="sf-row-meta">
              {row.current && <span className="sf-current">当前</span>}
              {row.status && <span className={row.busy ? 'session-busy' : 'sf-row-error'}>{row.status}</span>}
              <span>{row.time}</span>
              {row.sameTitle && <span className="session-entry-id">{row.id}</span>}
            </span>
            {row.loadError !== undefined && <span className="sf-row-error">{row.loadError}</span>}
            {children}
          </span>
        </button>
        <div className="sf-row-actions">
          {actions}
          <button
            ref={trigger}
            type="button"
            className="sf-action is-icon session-remove"
            aria-label={`删除会话 ${target}`}
            title={row.busy ? '请先结束运行再删除' : '删除会话'}
            aria-expanded={confirm !== undefined}
            disabled={row.busy || confirm?.busy}
            onClick={() => confirm === undefined ? setConfirm({ busy: false }) : cancel()}
          >
            <Icon name="trash" size={14} />
          </button>
        </div>
      </div>
      {confirm !== undefined && (
        <div className="session-confirm" role="group" aria-label="删除会话确认">
          <p>删除「{row.title}」？<span>{row.id}</span></p>
          <p>这条会话将永久删除。</p>
          {row.busy && <p>请先结束运行再删除。</p>}
          {confirm.error !== undefined && <p className="sf-row-error" role="alert">删除失败：{confirm.error}</p>}
          <div className="dock-confirm-actions">
            <button type="button" className="dock-confirm-btn" autoFocus disabled={confirm.busy} onClick={cancel}>
              取消
            </button>
            <button
              type="button"
              className="dock-confirm-btn is-danger"
              disabled={confirm.busy || row.busy}
              onClick={() => void remove()}
            >
              {confirm.busy ? '删除中…' : '确认删除'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
