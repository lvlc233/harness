import { useEffect, useMemo, useState } from 'react'
import { Check, ChevronRight, Copy, FileCode2, FileText, Folder, FolderOpen, Search, Terminal, X } from 'lucide-react'
import hljs from '@new-harness/client-ui-core/highlight'
import { fileLanguage, formatTokens, languageLabel } from '@new-harness/client-ui-core/format'
import { readHarnessDirectory, readHarnessFile, type HarnessWorkspace } from '@new-harness/client-ui-core/harness-runtime'
import { findProjectWorkspace, useUIStore } from '@new-harness/client-ui-core/store'

const langMap: Record<string, string> = { tsx: 'typescript', jsx: 'javascript', html: 'xml' }
const noFiles: string[] = []

function FileGlyph({ path, size = 13 }: { path: string; size?: number }) {
  return /\.[jt]sx?$/i.test(path) ? <FileCode2 size={size} /> : <FileText size={size} />
}

export function FilesView({ embedded = false }: { embedded?: boolean }) {
  const project = useUIStore((state) => state.projects.find((entry) => entry.id === state.activeProjectId))
  const workspace = useUIStore((state) => project && findProjectWorkspace(project, state.workspaces))
  const service = useUIStore((state) => state.service)
  if (!project || !workspace) {
    return (
      <div className="editor-missing">
        <p role="status">{service.status === 'connecting' ? '正在读取工作区…' : '请先绑定项目目录'}</p>
      </div>
    )
  }
  return <ProjectFiles key={JSON.stringify([workspace.id, workspace.path])} workspace={workspace} projectId={project.id} embedded={embedded} />
}

function ProjectFiles({ workspace, projectId, embedded }: { workspace: HarnessWorkspace; projectId: string; embedded: boolean }) {
  const openFiles = useUIStore((state) => state.fileProjectId === projectId ? state.openFiles : noFiles)
  const activeFile = useUIStore((state) => state.fileProjectId === projectId ? state.activeFile : null)
  const openFile = useUIStore((state) => state.openFile)
  const closeFile = useUIStore((state) => state.closeFile)
  const setActiveFile = useUIStore((state) => state.setActiveFile)
  const setTerminalOpen = useUIStore((state) => state.setTerminalOpen)
  const [query, setQuery] = useState('')
  const [mobilePane, setMobilePane] = useState<'tree' | 'editor'>(activeFile ? 'editor' : 'tree')
  const showEmbeddedPreview = embedded && mobilePane === 'editor' && !!activeFile

  function selectFile(path: string) {
    openFile(path, !embedded)
    setMobilePane('editor')
  }

  const explorer = (
    <aside className="explorer" style={showEmbeddedPreview ? { display: 'none' } : undefined}>
      <div className="explorer-head">
        <span className="eyebrow">资源管理器</span>
      </div>
      <label className="explorer-search">
        <Search size={12} aria-hidden="true" />
        <input
          aria-label="筛选已展开的文件"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="筛选已展开的文件"
        />
        {query && (
          <button type="button" onClick={() => setQuery('')} aria-label="清除筛选">
            <X size={11} />
          </button>
        )}
      </label>
      <div className="tree-scroll">
        <ProjectDirectory
          workspaceId={workspace.id}
          path=""
          depth={0}
          query={query.trim().toLowerCase()}
          activeFile={activeFile}
          onOpen={selectFile}
        />
      </div>
    </aside>
  )

  const editor = (
    <section className="editor">
      <div className="editor-tabs">
        <button
          type="button"
          className={embedded ? 'btn btn-sm' : 'editor-back'}
          onClick={() => setMobilePane('tree')}
        >
          ‹ 文件树
        </button>
        {openFiles.map((path) => (
          <div className="editor-tab" data-active={path === activeFile} key={path}>
            <button type="button" className="btn btn-sm" onClick={() => setActiveFile(path, !embedded)}>
              <FileGlyph path={path} size={11} />
              <span>{path.split(/[\\/]/).pop()}</span>
            </button>
            <button type="button" className="editor-tab-close" onClick={() => closeFile(path)} aria-label={'关闭 ' + path}>
              <X size={10} />
            </button>
          </div>
        ))}
        <div className="editor-tabs-space" />
      </div>
      {activeFile ? (
        <FilePreview key={activeFile} workspaceId={workspace.id} path={activeFile} />
      ) : (
        <div className="editor-missing">
          <div className="missing-icon"><FileCode2 size={20} /></div>
          <h2>选择文件查看内容</h2>
        </div>
      )}
    </section>
  )

  if (embedded) {
    return <div className="view-shell">{explorer}{showEmbeddedPreview && editor}</div>
  }
  return (
    <div className="view-shell">
      <header className="view-head">
        <div className="view-title">
          <h1>文件</h1>
          <span className="view-path mono">{workspace.path}</span>
        </div>
        <div className="view-actions">
          <button type="button" className="btn btn-sm" onClick={() => setTerminalOpen(true)}>
            <Terminal size={12} /> 终端
          </button>
        </div>
      </header>
      <div className="files-layout" data-mobile-pane={activeFile ? mobilePane : 'tree'}>
        {explorer}
        {editor}
      </div>
    </div>
  )
}

type DirectoryProps = {
  workspaceId: string
  path: string
  depth: number
  query: string
  activeFile: string | null
  onOpen: (path: string) => void
}

function ProjectDirectory({ workspaceId, path, depth, query, activeFile, onOpen }: DirectoryProps) {
  const [result, setResult] = useState<Awaited<ReturnType<typeof readHarnessDirectory>>>()
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())

  useEffect(() => {
    const controller = new AbortController()
    void readHarnessDirectory(workspaceId, path, controller.signal).then((directory) => {
      if (!controller.signal.aborted) setResult(directory)
    }, (failure: Error) => {
      if (!controller.signal.aborted) setError(failure.message)
    })
    return () => controller.abort()
  }, [workspaceId, path])

  if (error) return <div className="explorer-empty" role="alert">{error}</div>
  if (!result) return <div className="explorer-empty" role="status">正在读取目录…</div>

  const entries = result.entries.filter((entry) => entry.directory || entry.path.toLowerCase().includes(query))
  return (
    <div className="tree">
      {entries.map((entry) => {
        const entryPath = entry.path
        if (entry.directory) {
          const open = expanded.has(entryPath)
          return (
            <div key={entryPath}>
              <button
                type="button"
                className="tree-row dir"
                style={{ paddingLeft: 9 + depth * 13 }}
                aria-expanded={open}
                onClick={() => setExpanded((current) => {
                  const next = new Set(current)
                  if (next.has(entryPath)) next.delete(entryPath)
                  else next.add(entryPath)
                  return next
                })}
              >
                <ChevronRight size={10} className={open ? 'tree-chev open' : 'tree-chev'} />
                <span className="tree-icon">{open ? <FolderOpen size={13} /> : <Folder size={13} />}</span>
                <span className="tree-name">{entry.name}</span>
              </button>
              {open && (
                <ProjectDirectory
                  workspaceId={workspaceId}
                  path={entryPath}
                  depth={depth + 1}
                  query={query}
                  activeFile={activeFile}
                  onOpen={onOpen}
                />
              )}
            </div>
          )
        }
        return (
          <button
            type="button"
            key={entryPath}
            className="tree-row file"
            style={{ paddingLeft: 22 + depth * 13 }}
            data-active={entryPath === activeFile}
            onClick={() => onOpen(entryPath)}
          >
            <span className="tree-icon"><FileGlyph path={entryPath} /></span>
            <span className="tree-name">{entry.name}</span>
          </button>
        )
      })}
      {entries.length === 0 && <div className="explorer-empty">{query ? '没有匹配的文件' : '目录为空'}</div>}
      {result.truncated && <div className="explorer-empty">此目录仅显示前 300 项</div>}
    </div>
  )
}

function FilePreview({ workspaceId, path }: { workspaceId: string; path: string }) {
  const pushToast = useUIStore((state) => state.pushToast)
  const [content, setContent] = useState<string>()
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    void readHarnessFile(workspaceId, path, controller.signal).then((file) => {
      if (!controller.signal.aborted) setContent(file.text)
    }, (failure: Error) => {
      if (!controller.signal.aborted) setError(failure.message)
    })
    return () => controller.abort()
  }, [workspaceId, path])

  const highlighted = useMemo(() => {
    if (!content) return undefined
    const extension = fileLanguage(path)
    const language = langMap[extension] ?? extension
    if (!hljs.getLanguage(language)) return undefined
    return hljs.highlight(content, { language, ignoreIllegals: true }).value
  }, [content, path])
  const lineCount = content?.split('\n').length ?? 0

  async function copyPath() {
    try {
      await navigator.clipboard.writeText(path)
      setCopied(true)
    } catch {
      pushToast('无法访问剪贴板', 'warning')
    }
  }

  return (
    <>
      <div className="editor-breadcrumb">
        <span className="mono">{path}</span>
        <div className="editor-breadcrumb-actions">
          <button type="button" className="icon-btn sm" onClick={copyPath} aria-label={copied ? '路径已复制' : '复制路径'}>
            {copied ? <Check size={12} /> : <Copy size={12} />}
          </button>
        </div>
      </div>
      {error ? (
        <div className="editor-missing" role="alert"><p>{error}</p></div>
      ) : content === undefined ? (
        <div className="editor-missing" role="status"><p>正在读取文件…</p></div>
      ) : (
        <>
          <div className="editor-scroll">
            <div className="editor-code-row">
              <div className="editor-gutter" aria-hidden="true">
                {Array.from({ length: lineCount }, (_, index) => <span key={index}>{index + 1}</span>)}
              </div>
              <pre className="editor-code">
                {highlighted === undefined
                  ? <code>{content}</code>
                  : <code dangerouslySetInnerHTML={{ __html: highlighted }} />}
              </pre>
            </div>
          </div>
          <footer className="editor-status">
            <span className="mono">{languageLabel(path)}</span>
            <span className="mono">{lineCount} 行</span>
            <span className="mono">UTF-8</span>
            <span className="editor-status-space" />
            <span className="mono">{formatTokens(content.length)} 字符</span>
          </footer>
        </>
      )}
    </>
  )
}
