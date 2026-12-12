import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { IconName } from '../ui/icons'
import { Icon } from '../ui/icons'
import { panelBoxOf, type PanelBox } from '../ui/panel-box'

/** 菜单里的一行：界面动作、表面入口，或一条 `<home>/commands` 模板。 */
export interface SlashMenuItem {
  /** 稳定键。 */
  readonly key: string
  /** 分组标题。 */
  readonly group: string
  /** 主标签；模板命令是 `/name`。 */
  readonly label: string
  /** 右侧提示。 */
  readonly hint?: string
  /** 图标。 */
  readonly icon: IconName
}

/** 菜单宽度与高度：贴着输入卡，会话态向上开。 */
const MENU_WIDTH = 380
const MENU_MIN_HEIGHT = 180
const MENU_MAX_HEIGHT = 420

/** 输入框 `/` 菜单的属性。 */
export interface SlashMenuProps {
  /** 锚点：整张输入卡，用来算浮层位置。 */
  readonly anchor: HTMLElement | null
  /** 过滤后的行。 */
  readonly items: readonly SlashMenuItem[]
  /** 当前高亮行的下标。 */
  readonly active: number
  /** 悬停换高亮。 */
  readonly onHover: (index: number) => void
  /** 点击执行。 */
  readonly onPick: (index: number) => void
  /** 底部一行：读不到模板命令时的失败原因，或空清单的说明。 */
  readonly note?: string
}

/**
 * 输入框的 `/` 菜单：显示候选，不接管键盘。
 *
 * 焦点始终留在输入框里——继续打字就是在过滤，所以键盘（↑↓ / ↵ / esc / Tab）
 * 由输入框处理，这里只负责摆位置、画行、把高亮行滚进可视区。
 * @param props - 候选行、高亮位置与选择回调。
 * @returns 浮层；锚点还没量到时什么都不画。
 */
export function SlashMenu({ anchor, items, active, onHover, onPick, note }: SlashMenuProps) {
  const listRef = useRef<HTMLDivElement>(null)
  // 窗口尺寸变化时重新量一次；输入卡贴在视口底部，位置只跟视口走。
  const [version, setVersion] = useState(0)

  useEffect(() => {
    const onResize = () => setVersion((current) => current + 1)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const box = useMemo<PanelBox | undefined>(() => {
    if (anchor === null) return undefined
    return panelBoxOf(anchor.getBoundingClientRect(), {
      width: MENU_WIDTH,
      minHeight: MENU_MIN_HEIGHT,
      maxHeight: MENU_MAX_HEIGHT,
      preferUp: true,
    })
    // version 参与依赖：视口变了就重量。
  }, [anchor, items.length, version])

  useEffect(() => {
    const row = listRef.current?.querySelector<HTMLElement>('[data-active="true"]')
    row?.scrollIntoView({ block: 'nearest' })
  }, [active, items])

  if (box === undefined) return null

  const groups = new Map<string, SlashMenuItem[]>()
  for (const item of items) {
    const list = groups.get(item.group) ?? []
    list.push(item)
    groups.set(item.group, list)
  }

  return createPortal(
    <div
      // 鼠标按在菜单上不能把焦点从输入框拿走：onMouseDown 拦掉默认行为。
      className="slash-menu"
      role="listbox"
      aria-label="命令"
      style={{ left: box.left, top: box.top, width: box.width, maxHeight: box.maxHeight }}
      onMouseDown={(event) => event.preventDefault()}
    >
      <div className="slash-menu-list" ref={listRef}>
        {items.length === 0 ? (
          <p className="slash-menu-empty">没有匹配的命令。↵ 会把这行当普通消息发出去。</p>
        ) : [...groups.entries()].map(([group, rows]) => (
          <div key={group} role="group" aria-label={group}>
            <div className="command-group-title">{group}</div>
            {rows.map((item) => {
              const index = items.indexOf(item)
              return (
                <button
                  key={item.key}
                  type="button"
                  role="option"
                  aria-selected={index === active}
                  data-active={index === active}
                  className="command-item"
                  onMouseMove={() => {
                    if (index !== active) onHover(index)
                  }}
                  onClick={() => onPick(index)}
                >
                  <span className="command-item-icon">
                    <Icon name={item.icon} size={15} />
                  </span>
                  <span className="command-item-label">{item.label}</span>
                  {item.hint === undefined ? null : <span className="command-item-hint">{item.hint}</span>}
                </button>
              )
            })}
          </div>
        ))}
      </div>
      <div className="slash-menu-foot">
        {note === undefined ? (
          <>
            <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
            <span><kbd>↵</kbd> 执行</span>
            <span><kbd>esc</kbd> 关闭</span>
          </>
        ) : (
          <span className="slash-menu-note">{note}</span>
        )}
      </div>
    </div>,
    document.body,
  )
}
