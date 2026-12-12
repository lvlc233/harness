import { useEffect, useMemo, useRef, useState } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { filterCommands, useStudioCommands, type StudioCommand } from './commands'
import { useSurfaces, type SurfaceDef } from './surfaces'
import { Icon, type IconName } from '../ui/icons'

/** 命令中心里的一条可执行项：与 `/` 菜单同一份命令，外加会话行。 */
type CommandResult = StudioCommand

/**
 * 相对时间：只给人类读的一个短标签，不参与任何事实判断。
 * @param value - 毫秒时间戳。
 * @returns “刚刚 / 12 分钟 / 3 小时 / 2 天”。
 */
function timeAgo(value: number): string {
  const delta = Date.now() - value
  if (delta < 60_000) return '刚刚'
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} 分钟前`
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)} 小时前`
  return `${Math.floor(delta / 86_400_000)} 天前`
}

/**
 * 命令中心：唯一的“门”。
 *
 * 常驻界面里没有导航；新会话、旧会话、文件/任务/用量/轨迹/扩展/设置与插件
 * 表面都从这里进入。⌘K 打开；输入过滤，↑↓ 选择，↵ 执行，esc 关闭。
 */
function CommandCenter({ close }: { close: () => void }) {
  const surfaces = useSurfaces()
  const sessions = useUIStore((state) => state.sessions)
  const commands = useStudioCommands()
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)

  // 会话是数据，不是命令：它们只在这里并入列表，`/` 菜单不列它们。
  const results = useMemo<readonly CommandResult[]>(() => {
    const ordered = [...sessions].sort((left, right) => right.updatedAt - left.updatedAt)
    return [
      ...commands,
      ...ordered.map((session): CommandResult => ({
        key: `session:${session.id}`,
        group: '会话',
        label: session.title === '' ? '未命名会话' : session.title,
        hint: timeAgo(session.updatedAt),
        icon: 'sessions' as IconName,
        keywords: `session 会话 ${session.id}`,
        run: () => {
          useUIStore.getState().setActiveSession(session.id)
        },
      })),
    ]
  }, [commands, sessions])

  const filtered = useMemo(() => {
    // 空查询只列动作：命令中心是操作入口，会话是数据列表，浏览它属于会话表面；
    // 一旦开始输入就搜全部，不再替人隐藏任何会话。
    if (query.trim() === '') return results.filter((result) => result.group !== '会话')
    return filterCommands(results, query)
  }, [results, query])

  useEffect(() => {
    setActive(0)
  }, [query])

  useEffect(() => {
    const node = listRef.current?.querySelector<HTMLElement>('[data-active="true"]')
    node?.scrollIntoView({ block: 'nearest' })
  }, [active, filtered])

  const groups = useMemo(() => {
    const map = new Map<string, CommandResult[]>()
    for (const result of filtered) {
      const list = map.get(result.group) ?? []
      list.push(result)
      map.set(result.group, list)
    }
    return [...map.entries()]
  }, [filtered])

  const pick = (result: CommandResult | undefined) => {
    if (result === undefined) return
    // 打开另一个表面的命令自己会替换浮层；先关一次会把刚打开的那个撤回去。
    if (result.opensSurface !== true) close()
    result.run()
  }

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActive((index) => Math.min(index + 1, filtered.length - 1))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActive((index) => Math.max(index - 1, 0))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      pick(filtered[active])
    }
  }

  const sessionCount = sessions.length

  return (
    <div className="command-shell" aria-label="命令中心">
      <div className="command-search">
        <Icon name="search" size={19} />
        <input
          id="studio-command-input"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onInputKeyDown}
          placeholder="搜索会话、表面，或输入命令"
          aria-label="搜索会话、表面或命令"
          aria-controls="studio-command-list"
          aria-activedescendant={filtered[active] === undefined ? undefined : `command-item-${active}`}
          spellCheck={false}
          autoComplete="off"
        />
        <kbd className="command-esc">esc</kbd>
      </div>
      <div className="command-list" role="listbox" id="studio-command-list" ref={listRef}>
        {groups.length === 0 ? (
          <div className="command-empty">没有找到“{query.trim()}”。</div>
        ) : groups.map(([group, items]) => (
          <div key={group} role="group" aria-label={group}>
            <div className="command-group-title">{group}</div>
            {items.map((result) => {
              const index = filtered.indexOf(result)
              return (
                <button
                  key={result.key}
                  id={`command-item-${index}`}
                  type="button"
                  role="option"
                  aria-selected={index === active}
                  data-active={index === active}
                  className="command-item"
                  onMouseMove={() => setActive(index)}
                  onClick={() => pick(result)}
                >
                  <span className="command-item-icon">
                    <Icon name={result.icon} size={15} />
                  </span>
                  <span className="command-item-label">{result.label}</span>
                  {result.hint === undefined ? null : <span className="command-item-hint">{result.hint}</span>}
                </button>
              )
            })}
          </div>
        ))}
      </div>
      <div className="command-foot">
        <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
        <span><kbd>↵</kbd> 打开</span>
        <span><kbd>esc</kbd> 关闭</span>
        <span style={{ marginLeft: 'auto' }}>{sessionCount} 个会话</span>
      </div>
    </div>
  )
}

/** 命令中心表面定义。 */
export const commandCenterDef: SurfaceDef = {
  id: 'command-center',
  title: '命令中心',
  kind: 'command',
  icon: 'command',
  group: '全局',
  keywords: ['命令', '搜索', '会话', 'command', 'palette', 'spotlight'],
  initialFocus: '#studio-command-input',
  component: CommandCenter,
}
