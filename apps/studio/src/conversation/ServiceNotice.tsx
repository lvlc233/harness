import { useState } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { Icon } from '../ui/icons'

/** 服务状态条的摆放：会话里是输入区上方的一条，空态是提示行里的一段。 */
export type ServiceNoticeVariant = 'strip' | 'hint'

/** 服务状态条的属性。 */
export interface ServiceNoticeProps {
  /** 摆放位置。 */
  readonly variant: ServiceNoticeVariant
}

/**
 * 服务状态：连接中与断连时才出现；已连接时什么都不渲染。
 *
 * 断连时给的是服务端原文与真实的 `connectHarness` 重连，不假装还能用。
 * @param props - 摆放位置。
 * @returns 状态条、状态行或 null。
 */
export function ServiceNotice({ variant }: ServiceNoticeProps) {
  const status = useUIStore((state) => state.service.status)
  const error = useUIStore((state) => state.service.error)
  const connectHarness = useUIStore((state) => state.connectHarness)
  const [busy, setBusy] = useState(false)

  if (status === 'connected') return null

  const reconnect = () => {
    setBusy(true)
    void connectHarness().finally(() => setBusy(false))
  }

  if (variant === 'hint') {
    return (
      <span className="hero-status" role="status">
        <span
          className="hero-status-dot"
          data-tone={status === 'offline' ? 'error' : 'waiting'}
          aria-hidden="true"
        />
        <span className="hero-status-text" title={error}>
          {status === 'connecting' ? '正在连接本地 Harness…' : '本地 Harness 未连接'}
        </span>
        {status === 'offline' ? (
          <button type="button" className="hero-status-link" disabled={busy} onClick={reconnect}>
            {busy ? '重连中…' : '重新连接'}
          </button>
        ) : null}
      </span>
    )
  }

  if (status === 'connecting') {
    return (
      <div className="service-note" role="status">
        <span className="pulse-dot" aria-hidden="true" />
        <span>正在连接本地 Harness…</span>
      </div>
    )
  }

  return (
    <div className="service-note" data-tone="error" role="status">
      <Icon name="alert" size={13} />
      <span className="service-note-text" title={error}>
        {error === undefined ? '本地 Harness 未连接。' : error}
      </span>
      <button type="button" className="menu-link" disabled={busy} onClick={reconnect}>
        {busy ? '重连中…' : '重新连接'}
      </button>
    </div>
  )
}
