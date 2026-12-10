import { useState } from 'react'
import type { ChatPresentItem } from '@new-harness/client-ui-core/types'
import { Icon } from '../../ui/icons'
import { PresentSurface, usePresent } from '../../runtime/present'
import { useSurfaces } from '../../runtime/surfaces'

/**
 * 一次 present 在对话里的留痕行：打开了什么、谁触发的、一句理由。
 *
 * 它永远在，不随块的开合消失；折叠只折叠块，不折叠这一行。内联形态的块从这里
 * 长出来。壳画不出的状态在这里给一行明确的失败，不假装画了。
 * @param props - present 记录行。
 * @returns 留痕行与内联块。
 */
export function PresentLine({ item }: { item: ChatPresentItem }) {
  const surfaces = useSurfaces()
  const ui = usePresent()
  const [collapsed, setCollapsed] = useState(false)
  const titleOf = (state: string): string =>
    surfaces.defs.find((def) => def.id === state)?.title ?? state
  const titles = item.present.blocks.map((block) => titleOf(block.state)).join('、')
  const who = item.present.by === 'user' ? '你说' : 'agent'
  const inlineBlocks = item.present.form === 'inline'
    ? item.present.blocks.filter((block) => !ui.isClosed(item.id, block.state))
    : []
  const unsupported = item.present.blocks.filter(
    (block) => !surfaces.defs.some((def) => def.id === block.state),
  )
  return (
    <div className="present-line" data-form={item.present.form} role="status">
      <div className="present-line-head">
        <Icon name="expand" size={14} />
        <span className="present-line-who">{who}</span>
        <span className="present-line-what">打开「{titles}」</span>
        <span className="present-line-form">
          {item.present.form === 'focused' ? '整屏' : item.present.form === 'ambient' ? '边上' : '对话里'}
        </span>
        <span className="present-line-reason">{item.present.reason}</span>
        {inlineBlocks.length > 0 ? (
          <button
            type="button"
            className="present-line-toggle"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((value) => !value)}
          >
            {collapsed ? '展开' : '收起'}
          </button>
        ) : null}
      </div>
      {unsupported.map((block) => (
        <div className="present-unsupported" role="status" key={`unsupported-${block.state}`}>
          此壳不支持「{block.state}」：没有画它的组件。
        </div>
      ))}
      {collapsed ? null : inlineBlocks.map((block) => (
        <PresentSurface
          key={`${item.id}:${block.state}`}
          state={block.state}
          params={block.params}
          variant="inline"
          onClose={() => ui.closeBlock(item.id, block.state)}
        />
      ))}
    </div>
  )
}
