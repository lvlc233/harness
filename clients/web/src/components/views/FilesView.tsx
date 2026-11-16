import { useEffect, useMemo, useState } from 'react'
import hljs from '../../lib/highlight'
import {
  Check,
  ChevronRight,
  Copy,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  GitCompareArrows,
  Search,
  Terminal,
  X,
} from 'lucide-react'
import { useUIStore } from '../../lib/store'
import { fileLanguage, findFile, formatTokens, languageLabel } from '../../lib/format'
import type { FileNode } from '../../types'
import { DiffView } from '../chat/ToolCard'

const langMap: Record<string, string> = { tsx: 'typescript', jsx: 'javascript', html: 'xml' }

function FileGlyph({ path, size = 13 }: { path: string; size?: number }) {
  const ext = path.split('.').pop()?.toLowerCase()
  if (ext === 'ts' || ext === 'tsx' || ext === 'js' || ext === 'jsx') return <FileCode2 size={size} />
  return <FileText size={size} />
}

export function FilesView() {
  const files = useUIStore((state) => state.files)
  const openFiles = useUIStore((state) => state.openFiles)
  const activeFile = useUIStore((state) => state.activeFile)
  const openFile = useUIStore((state) => state.openFile)
  const closeFile = useUIStore((state) => state.closeFile)
  const setActiveFile = useUIStore((state) => state.setActiveFile)
  const sessions = useUIStore((state) => state.sessions)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const setTerminalOpen = useUIStore((state) => state.setTerminalOpen)
  const pushToast = useUIStore((state) => state.pushToast)
  const projects = useUIStore((state) => state.projects)
  const activeProjectId = useUIStore((state) => state.activeProjectId)
  const project = projects.find((entry) => entry.id === activeProjectId)
  const [query, setQuery] = useState('')
  const [openDirs, setOpenDirs] = useState<Set<string>>(
    new Set(['', 'src', 'src/components', 'src/lib', 'src/styles', 'docs', 'tests', '.harness']),
  )
  const [showDiff, setShowDiff] = useState(false)
  const [copied, setCopied] = useState(false)
  const [mobilePane, setMobilePane] = useState<'tree' | 'editor'>('tree')

  useEffect(() => {
    if (window.innerWidth <= 960 && activeFile) setMobilePane('editor')
  }, [])

  const session = sessions.find((entry) => entry.id === activeSessionId)
  const changes = session?.changes ?? []
  const changeMap = useMemo(() => new Map(changes.map((change) => [change.path, change])), [changes])
  const activeNode = activeFile ? findFile(files, activeFile) : undefined
  const activeChange = activeFile ? changeMap.get(activeFile) : undefined

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return null
    const out: FileNode[] = []
    const walk = (nodes: FileNode[]) => {
      nodes.forEach((node) => {
        if (node.type === 'file' && (node.path.toLowerCase().includes(needle) || node.name.toLowerCase().includes(needle))) {
          out.push(node)
        }
        if (node.children) walk(node.children)
      })
    }
    walk(files)
    return out.slice(0, 60)
  }, [files, query])

  const openMobileFile = (path: string) => {
    openFile(path)
    setMobilePane('editor')
  }

  const toggleDir = (path: string) => {
    setOpenDirs((current) => {
      const next = new Set(current)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const copyPath = async () => {
    if (!activeFile) return
    try {
      await navigator.clipboard.writeText(activeFile)
      setCopied(true)
      setTimeout(() => setCopied(false), 1400)
    } catch {
      pushToast('无法访问剪贴板', 'warning')
    }
  }

  const highlighted = useMemo(() => {
    if (!activeNode?.content) return ''
    const language = langMap[fileLanguage(activeNode.path)] ?? fileLanguage(activeNode.path)
    try {
      if (hljs.getLanguage(language)) {
        return hljs.highlight(activeNode.content, { language, ignoreIllegals: true }).value
      }
    } catch {
      /* fall through to plain text */
    }
    return hljs.highlightAuto(activeNode.content).value
  }, [activeNode?.path, activeNode?.content])

  const lineCount = activeNode?.content ? activeNode.content.split('\n').length : 0

  return (
    <div className="view-shell">
      <header className="view-head">
        <div className="view-title">
          <span className="view-eyebrow">WORKSPACE</span>
          <h1>文件</h1>
          <span className="view-path mono">{project?.path}</span>
        </div>
        <div className="view-actions">
          <span className="chip mono">
            {changes.length} 个变更
          </span>
          <button type="button" className="btn btn-sm" onClick={() => setTerminalOpen(true)}>
            <Terminal size={12} /> 终端
          </button>
        </div>
      </header>

      <div className="files-layout" data-mobile-pane={mobilePane}>
        <aside className="explorer">
          <div className="explorer-head">
            <span className="eyebrow">资源管理器</span>
            <span className="mono">{files[0]?.children?.length ?? 0} 项</span>
          </div>
          <label className="explorer-search">
            <Search size={12} />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="按文件名筛选"
            />
            {query && (
              <button type="button" onClick={() => setQuery('')} aria-label="清除">
                <X size={11} />
              </button>
            )}
          </label>

          <div className="tree-scroll">
            {filtered ? (
              <div className="tree">
                {filtered.map((node) => (
                  <button
                    type="button"
                    key={node.id}
                    className="tree-row"
                    data-active={node.path === activeFile}
                    onClick={() => openMobileFile(node.path)}
                  >
                    <span className="tree-icon"><FileGlyph path={node.path} /></span>
                    <span className="tree-name">{node.name}</span>
                    <span className="tree-path mono">{node.path}</span>
                  </button>
                ))}
                {filtered.length === 0 && <div className="explorer-empty">没有匹配的文件</div>}
              </div>
            ) : (
              <Tree
                nodes={files}
                depth={0}
                openDirs={openDirs}
                toggleDir={toggleDir}
                onOpen={openMobileFile}
                activeFile={activeFile}
                changeMap={changeMap}
              />
            )}
          </div>

          <div className="explorer-foot">
            <div className="explorer-change-summary">
              <GitCompareArrows size={12} />
              <span>未提交变更</span>
              <b className="mono">{changes.reduce((sum, change) => sum + change.additions, 0)}</b>
              <em className="mono">−{changes.reduce((sum, change) => sum + change.deletions, 0)}</em>
            </div>
            {changes.slice(0, 4).map((change) => (
              <button
                type="button"
                className="explorer-change-row"
                key={change.path}
                onClick={() => {
                  openMobileFile(change.path)
                  setShowDiff(true)
                }}
              >
                <span className="change-mark" data-status={change.status}>{change.status}</span>
                <span className="mono">{change.path}</span>
              </button>
            ))}
          </div>
        </aside>

        <section className="editor">
          <div className="editor-tabs">
            <button
              type="button"
              className="editor-back"
              onClick={() => setMobilePane('tree')}
              aria-label="返回文件列表"
            >
              ‹ 文件树
            </button>
            {openFiles.map((path) => {
              const node = findFile(files, path)
              const change = changeMap.get(path)
              return (
                <button
                  type="button"
                  key={path}
                  className="editor-tab"
                  data-active={path === activeFile}
                  onClick={() => setActiveFile(path)}
                >
                  <FileGlyph path={path} size={11} />
                  <span>{node?.name ?? path.split('/').pop()}</span>
                  {change && <span className="tab-change" data-status={change.status} />}
                  <span
                    className="editor-tab-close"
                    role="button"
                    tabIndex={0}
                    onClick={(event) => {
                      event.stopPropagation()
                      closeFile(path)
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') closeFile(path)
                    }}
                  >
                    <X size={10} />
                  </span>
                </button>
              )
            })}
            <div className="editor-tabs-space" />
          </div>

          {activeNode ? (
            <>
              <div className="editor-breadcrumb">
                <span className="mono">{activeNode.path.split('/').join('  ›  ')}</span>
                <div className="editor-breadcrumb-actions">
                  {activeChange && (
                    <button type="button" className="btn btn-sm" onClick={() => setShowDiff((value) => !value)}>
                      <GitCompareArrows size={11} />
                      {showDiff ? '查看文件' : '查看 diff'}
                    </button>
                  )}
                  <button type="button" className="icon-btn sm" onClick={copyPath} title="复制路径">
                    {copied ? <Check size={12} style={{ color: 'var(--success)' }} /> : <Copy size={12} />}
                  </button>
                </div>
              </div>

              {showDiff && activeChange ? (
                <div className="editor-diff">
                  <div className="editor-diff-head">
                    <span className="mono">{activeChange.path}</span>
                    <span className="mono">
                      <i style={{ color: 'var(--success)' }}>+{activeChange.additions}</i>{' '}
                      <em style={{ color: 'var(--danger)', fontStyle: 'normal' }}>−{activeChange.deletions}</em>
                    </span>
                  </div>
                  <DiffView lines={activeChange.diff} />
                </div>
              ) : (
                <div className="editor-scroll">
                  <div className="editor-code-row">
                    <div className="editor-gutter" aria-hidden="true">
                      {Array.from({ length: lineCount }, (_, index) => (
                        <span key={index}>{index + 1}</span>
                      ))}
                    </div>
                    <pre className="editor-code">
                      <code dangerouslySetInnerHTML={{ __html: highlighted }} />
                    </pre>
                  </div>
                </div>
              )}

              <footer className="editor-status">
                <span className="mono">{languageLabel(activeNode.path)}</span>
                <span className="mono">{lineCount} 行</span>
                <span className="mono">UTF-8</span>
                <span className="mono">LF</span>
                <span className="editor-status-space" />
                {activeChange && <span style={{ color: 'var(--accent)' }}>已修改</span>}
                <span className="mono">{formatTokens(activeNode.content?.length ?? 0)} 字符</span>
              </footer>
            </>
          ) : activeFile ? (
            <div className="editor-missing">
              <div className="missing-icon"><FileText size={20} /></div>
              <h2>该产物只有快照</h2>
              <p className="mono">{activeFile}</p>
              <p>这个文件由运行生成，但没有写入演示工作区。你可以在会话的产物卡片里预览它。</p>
              <button type="button" className="btn btn-sm" onClick={() => useUIStore.getState().setView('chat')}>
                回到会话
              </button>
            </div>
          ) : (
            <div className="editor-missing">
              <div className="missing-icon"><FileCode2 size={20} /></div>
              <h2>选择文件查看内容</h2>
              <p>从左侧资源管理器打开文件，或在命令面板里搜索文件名。</p>
            </div>
          )}
        </section>
      </div>
    </div>
  )
}

function Tree({
  nodes,
  depth,
  openDirs,
  toggleDir,
  onOpen,
  activeFile,
  changeMap,
}: {
  nodes: FileNode[]
  depth: number
  openDirs: Set<string>
  toggleDir: (path: string) => void
  onOpen: (path: string) => void
  activeFile: string | null
  changeMap: Map<string, { status: 'M' | 'A' | 'D'; additions: number; deletions: number }>
}) {
  return (
    <div className="tree">
      {nodes.map((node) => {
        if (node.type === 'dir') {
          const open = openDirs.has(node.path)
          return (
            <div key={node.id}>
              <button
                type="button"
                className="tree-row dir"
                style={{ paddingLeft: 9 + depth * 13 }}
                onClick={() => toggleDir(node.path)}
              >
                <ChevronRight size={10} className={open ? 'tree-chev open' : 'tree-chev'} />
                <span className="tree-icon">{open ? <FolderOpen size={13} /> : <Folder size={13} />}</span>
                <span className="tree-name">{node.name}</span>
              </button>
              {open && node.children && (
                <Tree
                  nodes={node.children}
                  depth={depth + 1}
                  openDirs={openDirs}
                  toggleDir={toggleDir}
                  onOpen={onOpen}
                  activeFile={activeFile}
                  changeMap={changeMap}
                />
              )}
            </div>
          )
        }
        const change = changeMap.get(node.path)
        return (
          <button
            type="button"
            key={node.id}
            className="tree-row file"
            style={{ paddingLeft: 22 + depth * 13 }}
            data-active={node.path === activeFile}
            onClick={() => onOpen(node.path)}
          >
            <span className="tree-icon"><FileGlyph path={node.path} /></span>
            <span className="tree-name">{node.name}</span>
            {change && (
              <span className="tree-change" data-status={change.status}>{change.status}</span>
            )}
          </button>
        )
      })}
    </div>
  )
}
