import { useEffect, useMemo, useRef, useState } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import type { Session } from '@new-harness/client-ui-core/types'
import { useSurfaces, type SurfaceDef } from './surfaces'
import { useStudioAppearance } from './appearance'
import { Icon, type IconName } from '../ui/icons'

/** 命令中心里的一条可执行项。 */
interface CommandResult {
  /** 稳定键。 */
  readonly key: string
  /** 分组标题。 */
  readonly group: string
  /** 主标签。 */
  readonly label: string
  /** 右侧提示（模式、时间、快捷键）。 */
  readonly hint?: string
  /** 图标。 */
  readonly icon: IconName
  /** 参与匹配的额外文本。 */
  readonly keywords?: string
  /** 执行。 */
  readonly run: () => void
}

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
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const appearance = useStudioAppearance()
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const results = useMemo<CommandResult[]>(() => {
    const store = useUIStore.getState()
    const list: CommandResult[] = []

    list.push({
      key: 'action:new',
      group: '操作',
      label: '新建会话',
      hint: '空白对话',
      icon: 'plus',
      keywords: 'new session 新会话 创建',
      run: () => {
        close()
        store.createSession()
        window.dispatchEvent(new CustomEvent('studio:focus-composer'))
      },
    })

    list.push({
      key: 'action:theme',
      group: '操作',
      label: appearance.theme === 'dark' ? '切换到纸白外观' : '切换到暗色外观',
      hint: appearance.theme === 'dark' ? 'Paper' : 'Dark',
      icon: appearance.theme === 'dark' ? 'sun' : 'moon',
      keywords: 'theme appearance 主题 外观 颜色 纸白 暗色',
      run: () => {
        close()
        appearance.setTheme(appearance.theme === 'dark' ? 'light' : 'dark')
      },
    })

    list.push({
      key: 'action:motion',
      group: '操作',
      label: appearance.motion ? '减少动态效果' : '恢复动态效果',
      hint: appearance.motion ? '开' : '关',
      icon: 'bolt',
      keywords: 'motion animation 动效 动态',
      run: () => {
        close()
        appearance.toggleMotion()
      },
    })

    list.push({
      key: 'action:mode-info',
      group: '操作',
      label: '查看当前方式',
      hint: '⌘I',
      icon: 'info',
      keywords: 'mode 模式 方式 当前 运行 inspect',
      run: () => {
        surfaces.open('mode-info')
      },
    })

    list.push({
      key: 'action:settings',
      group: '操作',
      label: '设置',
      hint: '外观与宿主信息',
      icon: 'settings',
      keywords: 'settings preferences 设置 偏好',
      run: () => {
        surfaces.open('settings')
      },
    })

    list.push({
      key: 'action:clear-sessions',
      group: '操作',
      label: '清空全部会话',
      hint: '需要确认',
      icon: 'trash',
      keywords: 'clear delete remove 清空 删除 全部 会话',
      run: () => {
        // 破坏性动作只发确认请求：输入区出确认条，确认后才真的删。
        close()
        window.dispatchEvent(new CustomEvent('studio:clear-sessions'))
      },
    })

    const current = sessions.find((session) => session.id === activeSessionId)
    if (current?.status === 'running') {
      list.push({
        key: 'action:stop',
        group: '操作',
        label: '停止当前运行',
        hint: 'Esc Esc',
        icon: 'stop',
        keywords: 'stop cancel 停止 取消',
        run: () => {
          close()
          store.stopRun(current.id)
        },
      })
    }

    // 全量列出，不截断：命令中心是人的入口，少列一条就等于替人藏了一个会话。
    const ordered = [...sessions].sort((left, right) => right.updatedAt - left.updatedAt)
    for (const session of ordered) {
      list.push({
        key: `session:${session.id}`,
        group: '会话',
        label: session.title === '' ? '未命名会话' : session.title,
        hint: timeAgo(session.updatedAt),
        icon: 'sessions',
        keywords: `session 会话 ${session.id}`,
        run: () => {
          close()
          useUIStore.getState().setActiveSession(session.id)
        },
      })
    }

    for (const def of surfaces.defs) {
      if (def.id === 'command-center' || def.hidden === true) continue
      list.push({
        key: `surface:${def.id}`,
        group: '打开',
        label: def.title,
        hint: def.group,
        icon: def.icon ?? 'expand',
        keywords: `surface open 打开 ${def.id} ${(def.keywords ?? []).join(' ')}`,
        run: () => {
          // 面板是加进 dock 的：命令中心先退出，不然浮层会挡住刚打开的面板。
          close()
          surfaces.open(def.id)
        },
      })
    }

    return list
  }, [sessions, activeSessionId, appearance, surfaces, close])

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    // 空查询只列动作：命令中心是操作入口，会话是数据列表，浏览它属于会话表面；
    // 一旦开始输入就搜全部，不再替人隐藏任何会话。
    if (needle === '') return results.filter((result) => result.group !== '会话')
    return results.filter((result) => {
      const haystack = `${result.label} ${result.hint ?? ''} ${result.keywords ?? ''} ${result.group}`.toLowerCase()
      return haystack.includes(needle)
    }).sort((left, right) => {
      const leftStarts = left.label.toLowerCase().startsWith(needle) ? 0 : 1
      const rightStarts = right.label.toLowerCase().startsWith(needle) ? 0 : 1
      return leftStarts - rightStarts
    })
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
          ref={inputRef}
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
  component: CommandCenter,
}
