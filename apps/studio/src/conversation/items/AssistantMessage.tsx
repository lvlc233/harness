import type { ChatAssistantItem } from '@new-harness/client-ui-core/types'
import { MessageAttachments } from '../AttachmentView'
import { useUIStore } from '@new-harness/client-ui-core/store'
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
          {item.text === '' ? null : <QuoteButton text={item.text} />}
        </div>
      )}
    </article>
  )
}

/** 把选中的文字或整条回复带进输入框，供用户补充批注。 */
function QuoteButton({ text }: { text: string }) {
  const addQuote = useUIStore((state) => state.addQuote)
  const quoteToComposer = () => {
    const selected = window.getSelection()?.toString().trim() ?? ''
    const quote = selected !== '' ? selected : text
    if (quote.trim() === '') return
    addQuote({ label: selected !== '' ? '选中一段回复' : '助手回复', text: quote })
    window.dispatchEvent(new CustomEvent('studio:focus-composer'))
  }

  return (
    <button
      type="button"
      className="msg-quote"
      title="把选中文字（未选中则整条）带回输入框，下一轮连同你的批注一起发给 Agent"
      onClick={quoteToComposer}
    >
      引用这条
    </button>
  )
}
