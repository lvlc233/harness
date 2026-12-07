import { useLayoutEffect, useRef, useState } from 'react'
import type { ChatUserItem } from '@new-harness/client-ui-core/types'
import { MessageAttachments } from '../AttachmentView'
import { CopyButton } from '../CopyButton'

/** 用户消息折叠前的行数。 */
const COLLAPSE_LINES = 14

/**
 * 用户消息：右对齐的软气泡，附件在上、正文在下，hover 时出现复制。
 *
 * 超长正文默认折叠到 14 行，需要时展开；折叠只影响显示，复制与发送的仍是全文。
 * @param props - 一条用户消息。
 * @returns 用户气泡。
 */
export function UserMessage({ item }: { item: ChatUserItem }) {
  const [expanded, setExpanded] = useState(false)
  const [overflowing, setOverflowing] = useState(false)
  const textRef = useRef<HTMLParagraphElement>(null)

  useLayoutEffect(() => {
    const element = textRef.current
    if (element === null) return
    const lineHeight = Number.parseFloat(window.getComputedStyle(element).lineHeight)
    const limit = (Number.isFinite(lineHeight) ? lineHeight : 24) * COLLAPSE_LINES
    setOverflowing(element.scrollHeight > limit + 1)
  }, [item.text])

  const collapsed = overflowing && !expanded
  const attachments = item.attachments ?? []

  return (
    <article className="msg msg-user" aria-label="你的消息">
      <div className="msg-user-bubble">
        {attachments.length > 0 ? <MessageAttachments attachments={attachments} /> : null}
        <p className="msg-user-text" ref={textRef} data-collapsed={collapsed ? 'true' : undefined}>
          {item.text}
        </p>
        {overflowing ? (
          <button
            type="button"
            className="msg-more"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? '收起' : '显示全部'}
          </button>
        ) : null}
        <div className="msg-actions">
          <CopyButton text={item.text} label="复制这条消息" />
        </div>
      </div>
    </article>
  )
}
