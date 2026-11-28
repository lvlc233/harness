import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowRight,
  Blocks,
  Camera,
  ChartNoAxesColumn,
  Check,
  Command,
  FileText,
  FolderTree,
  ListChecks,
  MessageSquare,
  Moon,
  Plus,
  Search,
  Settings2,
  Sun,
  Terminal,
  Wand2,
  X,
} from 'lucide-react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { flattenFiles, relativeTime } from '@new-harness/client-ui-core/format'
import { modKey } from '@new-harness/client-ui-core/platform'

interface PaletteResult {
  id: string
  group: string
  title: string
  subtitle?: string
  icon: typeof Search
  hint?: string
  keywords: string
  action: () => void
}

export function CommandPalette() {
  const close = () => useUIStore.getState().setPaletteOpen(false)
  const state = useUIStore()
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    inputRef.current?.focus()
    return () => {
      const previous = previousFocusRef.current
      requestAnimationFrame(() => {
        if (previous?.isConnected) previous.focus()
      })
    }
  }, [])

  const results = useMemo<PaletteResult[]>(() => {
    const actions: PaletteResult[] = [
      {
        id: 'a-new',
        group: '操作',
        title: '新建会话',
        subtitle: '在当前工作区开始一条新的线程',
        icon: Plus,
        hint: modKey('N'),
        keywords: 'new session chat 新建 会话',
        action: () => useUIStore.getState().createSession(),
      },
      {
        id: 'a-files',
        group: '操作',
        title: '打开工作区文件',
        subtitle: '浏览、编辑与查看 diff',
        icon: FolderTree,
        keywords: 'files workspace 文件 目录',
        action: () => useUIStore.getState().setView('files'),
      },
      {
        id: 'a-tasks',
        group: '操作',
        title: '查看后台任务',
        subtitle: '子智能体、后台作业与自动化',
        icon: ListChecks,
        keywords: 'tasks jobs agents 任务 子智能体',
        action: () => useUIStore.getState().setView('tasks'),
      },
      {
        id: 'a-insights',
        group: '操作',
        title: '打开用量分析',
        subtitle: 'Token、成本与工具耗时',
        icon: ChartNoAxesColumn,
        keywords: 'usage insights cost tokens 用量 成本',
        action: () => useUIStore.getState().setView('insights'),
      },
      {
        id: 'a-ext',
        group: '操作',
        title: '管理扩展',
        subtitle: 'MCP、技能与钩子',
        icon: Blocks,
        keywords: 'mcp skills hooks extensions 扩展 技能',
        action: () => useUIStore.getState().setView('extensions'),
      },
      {
        id: 'a-settings',
        group: '操作',
        title: '打开设置',
        subtitle: '外观、模型、权限与数据',
        icon: Settings2,
        hint: modKey(','),
        keywords: 'settings preferences 设置',
        action: () => useUIStore.getState().setSettingsOpen(true),
      },
      {
        id: 'a-theme',
        group: '操作',
        title: state.theme === 'dark' ? '切换到浅色主题' : '切换到深色主题',
        subtitle: '外观会立即应用',
        icon: state.theme === 'dark' ? Sun : Moon,
        keywords: 'theme dark light appearance 主题 深色 浅色',
        action: () => useUIStore.getState().setTheme(state.theme === 'dark' ? 'light' : 'dark'),
      },
      {
        id: 'a-terminal',
        group: '操作',
        title: state.terminalOpen ? '关闭终端' : '打开终端',
        subtitle: '在当前工作区执行命令',
        icon: Terminal,
        hint: modKey('`'),
        keywords: 'terminal shell 终端',
        action: () => useUIStore.getState().toggleTerminal(),
      },
      {
        id: 'a-checkpoint',
        group: '操作',
        title: '创建检查点',
        subtitle: '记录当前文件状态，可随时还原',
        icon: Camera,
        keywords: 'checkpoint snapshot 检查点 快照',
        action: () => useUIStore.getState().createCheckpoint(),
      },
      {
        id: 'a-compact',
        group: '操作',
        title: '压缩上下文',
        subtitle: '保留结论，压缩较早的工具输出',
        icon: Wand2,
        keywords: 'compact context 压缩 上下文',
        action: () => useUIStore.getState().compactContext(),
      },
      {
        id: 'a-export',
        group: '操作',
        title: '导出当前会话',
        subtitle: '下载为 Markdown',
        icon: FileText,
        keywords: 'export markdown 导出 会话',
        action: () => useUIStore.getState().exportSession(useUIStore.getState().activeSessionId),
      },
    ]

    const projects = state.projects
    const sessions: PaletteResult[] = state.sessions
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 7)
      .map((session) => {
        const project = projects.find((entry) => entry.id === session.projectId)
        return {
          id: `s-${session.id}`,
          group: '会话',
          title: session.title,
          subtitle: `${project?.name ?? ''} · ${relativeTime(session.updatedAt)}`,
          icon: MessageSquare,
          keywords: `${session.title} ${project?.name ?? ''} session`,
          action: () => useUIStore.getState().setActiveSession(session.id),
        }
      })

    const files: PaletteResult[] = flattenFiles(state.files)
      .filter((file) => file.type === 'file')
      .map((file) => ({
        id: `f-${file.id}`,
        group: '文件',
        title: file.name,
        subtitle: file.path === file.name ? '工作区根目录' : file.path,
        icon: FileText,
        keywords: `${file.path} ${file.name}`,
        action: () => useUIStore.getState().openFile(file.path),
      }))

    const all = [...actions, ...sessions, ...files]
    const needle = query.trim().toLowerCase()
    if (!needle) return all.slice(0, 18)
    return all
      .map((item) => {
        const haystack = `${item.title} ${item.subtitle ?? ''} ${item.keywords}`.toLowerCase()
        return { item, index: haystack.indexOf(needle) }
      })
      .filter((entry) => entry.index >= 0)
      .slice(0, 22)
      .map((entry) => entry.item)
  }, [query, state.theme, state.terminalOpen, state.sessions, state.projects, state.files])

  useEffect(() => {
    setActive(0)
  }, [query])

  useEffect(() => {
    const child = listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)
    child?.scrollIntoView({ block: 'nearest' })
  }, [active])

  const run = (result: PaletteResult | undefined) => {
    if (!result) return
    close()
    setTimeout(() => result.action(), 30)
  }

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActive((value) => Math.min(results.length - 1, value + 1))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActive((value) => Math.max(0, value - 1))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      run(results[active])
    } else if (event.key === 'Escape') {
      close()
    }
  }

  const grouped: Array<{ group: string; items: Array<{ result: PaletteResult; index: number }> }> = []
  results.forEach((result, index) => {
    const last = grouped[grouped.length - 1]
    if (last && last.group === result.group) last.items.push({ result, index })
    else grouped.push({ group: result.group, items: [{ result, index }] })
  })

  return createPortal(
    <div className="palette-scrim" onMouseDown={close} role="presentation">
      <div className="palette" onMouseDown={(event) => event.stopPropagation()} role="dialog" aria-label="命令面板">
        <div className="palette-input-wrap">
          <Search size={16} className="palette-search-icon" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder="搜索会话、文件或输入命令…"
            aria-label="搜索命令"
          />
          {query ? (
            <button type="button" className="icon-btn sm" onClick={() => setQuery('')} aria-label="清除">
              <X size={13} />
            </button>
          ) : (
            <span className="palette-mode mono">{modKey('K')}</span>
          )}
        </div>

        <div className="palette-list" ref={listRef}>
          {results.length === 0 && (
            <div className="palette-empty">
              <Command size={18} />
              <p>没有匹配项</p>
              <span>试试「任务」「设置」或文件名</span>
            </div>
          )}
          {grouped.map((group) => (
            <div className="palette-group" key={group.group}>
              <div className="palette-group-label">{group.group}</div>
              {group.items.map(({ result, index }) => {
                const Icon = result.icon
                return (
                  <button
                    type="button"
                    key={result.id}
                    data-index={index}
                    className="palette-item"
                    data-active={index === active}
                    onMouseMove={() => setActive(index)}
                    onClick={() => run(result)}
                  >
                    <span className="palette-icon">
                      <Icon size={14} />
                    </span>
                    <span className="palette-text">
                      <span className="palette-title">{result.title}</span>
                      {result.subtitle && <span className="palette-subtitle">{result.subtitle}</span>}
                    </span>
                    {result.hint && <span className="kbd">{result.hint}</span>}
                    {index === active && <ArrowRight size={12} className="palette-arrow" />}
                  </button>
                )
              })}
            </div>
          ))}
        </div>

        <footer className="palette-foot">
          <span>
            <span className="kbd">↑</span> <span className="kbd">↓</span> 选择
          </span>
          <span>
            <span className="kbd">↵</span> 打开
          </span>
          <span>
            <span className="kbd">esc</span> 关闭
          </span>
          <span className="palette-foot-brand mono">
            <Check size={10} /> HARNESS
          </span>
        </footer>
      </div>
    </div>,
    document.body,
  )
}
