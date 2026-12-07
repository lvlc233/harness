import { useState } from 'react'
import type { ChatNoticeItem } from '@new-harness/client-ui-core/types'
import { Icon } from '../../ui/icons'
import { CopyButton } from '../CopyButton'
import { noticePresentation } from '../notice'

/**
 * 系统提示：普通事件与系统状态是一行居中的小字；错误是带图标的可复制提示。
 *
 * 宿主原文里已知的「agent is busy」（上一轮还在结束）映射成一句中文，原文收进
 * 「详情」保持可读可复制；其余错误原样显示。不提供重试——后端没有重跑端点的
 * 前提下，按钮只会让界面看起来能做到它做不到的事。
 * @param props - 一条系统提示。
 * @returns 提示行或提示块。
 */
export function NoticeLine({ item }: { item: ChatNoticeItem }) {
  const [expanded, setExpanded] = useState(false)

  if (item.tone !== 'error') {
    return (
      <div className="notice-line">
        <span className="notice-rule" aria-hidden="true" />
        <span className="notice-text">{item.text}</span>
        <span className="notice-rule" aria-hidden="true" />
      </div>
    )
  }

  const presentation = noticePresentation(item.text)
  const hasDetail = presentation.detail !== undefined

  return (
    <div className="notice" data-tone="error" role="status">
      <div className="notice-main">
        <Icon name="alert" size={13} />
        <span className="notice-text">
          {presentation.message}
          {hasDetail ? (
            <>
              {' '}
              <button
                type="button"
                className="notice-more"
                aria-expanded={expanded}
                aria-label={expanded ? '收起原始错误详情' : '展开原始错误详情'}
                onClick={() => setExpanded((value) => !value)}
              >
                {expanded ? '收起详情' : '详情'}
              </button>
            </>
          ) : null}
        </span>
        <CopyButton text={item.text} label="复制错误详情" />
      </div>
      {expanded && presentation.detail !== undefined ? (
        <pre className="notice-detail">{presentation.detail}</pre>
      ) : null}
    </div>
  )
}
