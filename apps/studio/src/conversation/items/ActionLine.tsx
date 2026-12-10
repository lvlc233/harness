import { useState } from 'react'
import type { ChatActionItem } from '@new-harness/client-ui-core/types'
import { Icon } from '../../ui/icons'

/**
 * 一次动作执行在对话里的留痕行：哪个动作、成功还是失败、回执或原因。
 *
 * 与 present 的留痕同一套观感：一行不可编辑的记录，不随别的块开合消失；
 * 动作结果可按需展开成 JSON。失败在这里给一行明确原因，不静默丢。
 * @param props - 动作执行记录。
 * @returns 留痕行。
 */
export function ActionLine({ item }: { item: ChatActionItem }) {
  const [open, setOpen] = useState(false)
  const failed = item.action.status === 'failed'
  const title = item.action.title === '' ? '动作' : item.action.title
  const result = item.action.result
  return (
    <div className="present-line action-line" data-status={item.action.status} role="status">
      <div className="present-line-head">
        <Icon name={failed ? 'alert' : 'bolt'} size={14} />
        <span className="present-line-who">agent</span>
        <span className="present-line-what">
          {failed ? `「${title}」没有执行` : `执行「${title}」`}
        </span>
        {item.action.action === '' ? null : (
          <span className="present-line-form mono">{item.action.action}</span>
        )}
        <span className="present-line-reason">
          {failed ? item.action.error : (item.action.receipt ?? '完成')}
        </span>
        {failed || result === undefined ? null : (
          <button
            type="button"
            className="present-line-toggle"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
          >
            {open ? '收起' : '结果'}
          </button>
        )}
      </div>
      {open && result !== undefined ? (
        <pre className="action-result mono">{JSON.stringify(result, null, 2)}</pre>
      ) : null}
    </div>
  )
}
