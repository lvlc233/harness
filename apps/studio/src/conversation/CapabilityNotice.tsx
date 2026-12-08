import { Icon } from '../ui/icons'

/** 一条能力动作的结果提示：挂在输入区上方，不写进对话记录。 */
export interface CapabilityNoticeModel {
  /** 状态：试用、完成、需要补充、失败。 */
  readonly tone: 'trial' | 'done' | 'question' | 'error'
  /** 一行结果；失败时是宿主原文。 */
  readonly title: string
  /** 补充说明；不重复 title。 */
  readonly detail?: string
  /** 能打开的表面 id。 */
  readonly surfaceId?: string
  /** 打开按钮的文案。 */
  readonly openLabel?: string
}

export interface CapabilityNoticeProps {
  readonly notice: CapabilityNoticeModel
  /** 打开相关表面；没有 surfaceId 时不显示按钮。 */
  readonly onOpen: () => void
  /** 收起这条提示。 */
  readonly onDismiss: () => void
}

/**
 * 能力动作的结果提示。
 *
 * 它只是宿主回执的投影：试用与已留下分开说，失败显示 host 原文，不替失败找理由。
 *
 * @param props - 提示内容与两个动作。
 * @returns 输入区上方的一行。
 */
export function CapabilityNotice({ notice, onOpen, onDismiss }: CapabilityNoticeProps) {
  const failure = notice.tone === 'error'
  return (
    <div className="capability-notice" data-tone={notice.tone} role={failure ? 'alert' : 'status'}>
      <Icon name={failure ? 'alert' : notice.tone === 'question' ? 'info' : 'bolt'} size={14} />
      <div className="capability-notice-body">
        <span className="capability-notice-title">{notice.title}</span>
        {notice.detail === undefined ? null : (
          <span className="capability-notice-detail">{notice.detail}</span>
        )}
      </div>
      {notice.surfaceId === undefined ? null : (
        <button type="button" className="menu-link" onClick={onOpen}>
          {notice.openLabel ?? '打开'}
        </button>
      )}
      <button type="button" className="icon-button" onClick={onDismiss} aria-label="收起">
        <Icon name="close" size={13} />
      </button>
    </div>
  )
}
