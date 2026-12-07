import type { ChatAssistantItem } from '@new-harness/client-ui-core/types'
import { MessageAttachments } from '../AttachmentView'
import { CopyButton } from '../CopyButton'
import { Markdown } from '../Markdown'

/**
 * 助手消息：没有气泡，正文直接落在阅读列上，流式时末尾有一个克制的插入点。
 *
 * 正文用 markdown 渲染；附件（模型回复里的图片）排在正文下面；hover 时出现
 * 复制全文——复制的是这条消息的原文，不是渲染后的文本。
 * @param props - 一条助手消息。
 * @returns 正文块。
 */
export function AssistantMessage({ item }: { item: ChatAssistantItem }) {
  const attachments = item.attachments ?? []

  return (
    <article
      className="msg msg-assistant"
      aria-label="Harness 的回复"
      data-streaming={item.streaming === true ? 'true' : undefined}
    >
      {item.text === '' ? null : <Markdown source={item.text} />}
      {attachments.length > 0 ? <MessageAttachments attachments={attachments} /> : null}
      {item.text === '' && attachments.length === 0 ? null : (
        <div className="msg-actions">
          {item.text === '' ? null : <CopyButton text={item.text} label="复制这条回复" />}
        </div>
      )}
    </article>
  )
}
