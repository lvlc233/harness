import { useState } from 'react'
import type { ChatAssistantItem, ChatToolItem } from '@new-harness/client-ui-core/types'
import { useSurfaces } from '../../runtime/surfaces'
import { Icon } from '../../ui/icons'
import { MessageAttachments } from '../AttachmentView'
import { CopyButton } from '../CopyButton'
import { Markdown } from '../Markdown'
import { openablePathOf, toolDisplayNameOf, toolStatusText, toolSummaryOf } from '../tools'

/** 让时间线里的工具卡展开并滚进视野；由 ToolActivity 自己的监听器接。 */
function revealTool(itemId: string): void {
  window.dispatchEvent(new CustomEvent<string>('studio:reveal-tool', { detail: itemId }))
}

/**
 * 助手消息：没有气泡，正文直接落在阅读列上，流式时末尾有一个克制的插入点。
 *
 * 正文用 markdown 渲染；这条回复之前连续执行过的工具卡作为可点击依据：单条时
 * 点文字/「依据」直接跳过去，多条时展开依据列表，每条可跳结果或打开文件。
 * 依据只取同一轮里紧挨这条回复之前的工具，不做语义匹配。
 * @param props - 一条助手消息与它之前连续的工具卡。
 * @returns 正文块。
 */
export function AssistantMessage({
  item,
  sources = [],
}: {
  item: ChatAssistantItem
  sources?: readonly ChatToolItem[]
}) {
  const attachments = item.attachments ?? []
  const surfaces = useSurfaces()
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const claim = () => {
    if (sources.length === 1) {
      revealTool(sources[0]!.id)
      return
    }
    setSourcesOpen((value) => !value)
  }
  const hasSources = sources.length > 0

  return (
    <article
      className="msg msg-assistant"
      aria-label="Harness 的回复"
      data-streaming={item.streaming === true ? 'true' : undefined}
    >
      {item.text === '' ? null : (
        <Markdown
          source={item.text}
          onClaim={hasSources ? claim : undefined}
          sourceCount={hasSources ? sources.length : undefined}
        />
      )}
      {sourcesOpen && hasSources ? (
        <div className="msg-sources" role="region" aria-label="这条回复用到的工具记录">
          <div className="msg-sources-head">
            <span className="msg-sources-title">这条回复之前连续执行过的工具</span>
            <button type="button" className="msg-sources-close" onClick={() => setSourcesOpen(false)}>
              收起
            </button>
          </div>
          <ul className="msg-source-list">
            {sources.map((source) => {
              const path = openablePathOf(source)
              const summary = toolSummaryOf(source.tool)
              const status = toolStatusText(source.tool.status)
              return (
                <li key={source.id} className="msg-source-row">
                  <Icon name="tool" size={13} />
                  <span className="msg-source-name">{toolDisplayNameOf(source)}</span>
                  {summary === undefined ? null : <span className="msg-source-summary">{summary}</span>}
                  {status === '' ? null : <span className="msg-source-status">{status}</span>}
                  <button type="button" className="msg-source-action" onClick={() => revealTool(source.id)}>
                    查看结果
                  </button>
                  {path === undefined ? null : (
                    <button
                      type="button"
                      className="msg-source-action"
                      onClick={() => surfaces.open('files', { path })}
                    >
                      打开文件
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}
      {attachments.length > 0 ? <MessageAttachments attachments={attachments} /> : null}
      {item.text === '' && attachments.length === 0 ? null : (
        <div className="msg-actions">
          {hasSources ? (
            <button
              type="button"
              className="msg-sources-toggle"
              aria-expanded={sourcesOpen}
              title="这条回复用到的工具记录"
              onClick={() => setSourcesOpen((value) => !value)}
            >
              依据 {sources.length}
            </button>
          ) : null}
          {item.text === '' ? null : <CopyButton text={item.text} label="复制这条回复" />}
        </div>
      )}
    </article>
  )
}
