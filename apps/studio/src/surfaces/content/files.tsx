import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import hljs, { languageDefs } from '@new-harness/client-ui-core/highlight'
import { fileLanguage, languageLabel } from '@new-harness/client-ui-core/format'
import { readHarnessDirectory, readHarnessFile } from '@new-harness/client-ui-core/harness-runtime'
import { Icon } from '../../ui/icons'
import { useUIStore } from '@new-harness/client-ui-core/store'
import type { SurfaceRenderProps } from '../../runtime/surfaces'
import { Action, Chip, Empty, Failure, Loading, ReadOnly, errorText, useCopy } from './shared'

/** `/api/tree` 的一行。 */
interface DirEntry {
  readonly name: string
  readonly path: string
  readonly directory: boolean
  readonly link: boolean
}

/** 一层目录的读取状态。 */
interface Listing {
  readonly status: 'loading' | 'ready' | 'error'
  readonly entries?: readonly DirEntry[]
  readonly truncated?: boolean
  readonly error?: string
}

/** 一个文件的读取状态。 */
interface FileState {
  readonly path: string
  readonly status: 'loading' | 'ready' | 'error'
  readonly text?: string
  readonly error?: string
}

/** 已注册语法里可用的语言名；高亮只用这套，不额外引入语言包。 */
const HIGHLIGHT_LANGUAGES = new Set(Object.keys(languageDefs))

/** 扩展名到 hljs 语言的别名：tsx/jsx/html 由核心的 typescript/javascript/xml 承担。 */
const LANGUAGE_ALIAS: Record<string, string> = {
  tsx: 'typescript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  jsx: 'javascript',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  html: 'xml',
  htm: 'xml',
  svg: 'xml',
}

/** 超过这个字节数不做语法高亮：高亮是同步的，大文件会把打开动作卡住。 */
const HIGHLIGHT_LIMIT = 240_000

/**
 * 取一个文件可用的高亮语言；没有注册对应语言时返回 undefined（按纯文本显示）。
 * @param path - 文件路径。
 * @returns 语言名；不支持时 undefined。
 */
function highlightLanguageOf(path: string): string | undefined {
  const raw = fileLanguage(path)
  const candidate = LANGUAGE_ALIAS[raw] ?? raw
  return HIGHLIGHT_LANGUAGES.has(candidate) ? candidate : undefined
}

/**
 * 把相对路径拆成祖先后目录（不含自身）。
 * @param path - 文件路径，接受 `/` 与 `\`。
 * @returns 逐级目录路径。
 */
function ancestorsOf(path: string): string[] {
  const parts = path.split(/[\\/]/).filter((part) => part !== '')
  const dirs: string[] = []
  let dir = ''
  for (const part of parts.slice(0, -1)) {
    dir = dir === '' ? part : `${dir}/${part}`
    dirs.push(dir)
  }
  return dirs
}

/**
 * 文件表面：逐层懒加载的目录树与只读代码预览。
 *
 * `params.path` 可以让这个表面直接从某个文件打开（工具结果里的「打开文件」走这里）。
 * 目录只读一层，展开才读下一层；文件预览只读——宿主没有写文件的端点。
 */
export function FilesSurface({ params }: SurfaceRenderProps) {
  const initialPath = typeof params.path === 'string' && params.path !== '' ? params.path : undefined
  const [listings, setListings] = useState<Record<string, Listing>>({})
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(['']))
  const [file, setFile] = useState<FileState | undefined>(undefined)
  const [view, setView] = useState<'tree' | 'preview'>(initialPath === undefined ? 'tree' : 'preview')
  const controllerRef = useRef<AbortController | undefined>(undefined)
  const { copied, copy } = useCopy()
  const canReference = useUIStore((state) => {
    const active = state.sessions.find((entry) => entry.id === state.activeSessionId)
    return state.service.status === 'connected' && active?.status !== 'running' && active?.status !== 'waiting'
  })
  const fileRequest = useRef(0)

  const loadDir = useCallback(async (path: string): Promise<void> => {
    const controller = controllerRef.current
    if (controller === undefined || controller.signal.aborted) return
    setListings((previous) => ({ ...previous, [path]: { status: 'loading' } }))
    try {
      const listing = await readHarnessDirectory('local', path, controller.signal)
      if (controller.signal.aborted) return
      setListings((previous) => ({
        ...previous,
        [path]: { status: 'ready', entries: listing.entries, truncated: listing.truncated },
      }))
    } catch (error) {
      if (controller.signal.aborted) return
      setListings((previous) => ({ ...previous, [path]: { status: 'error', error: errorText(error) } }))
    }
  }, [])

  const loadFile = useCallback(async (path: string): Promise<void> => {
    const controller = controllerRef.current
    if (controller === undefined || controller.signal.aborted) return
    const requestId = ++fileRequest.current
    setFile({ path, status: 'loading' })
    try {
      const content = await readHarnessFile('local', path, controller.signal)
      if (controller.signal.aborted || requestId !== fileRequest.current) return
      setFile({ path, status: 'ready', text: content.text })
    } catch (error) {
      if (controller.signal.aborted || requestId !== fileRequest.current) return
      setFile({ path, status: 'error', error: errorText(error) })
    }
  }, [])

  const revealPath = useCallback(async (path: string): Promise<void> => {
    const dirs = ancestorsOf(path)
    if (dirs.length === 0) return
    setExpanded((previous) => new Set(['', ...previous, ...dirs]))
    for (const dir of dirs) await loadDir(dir)
  }, [loadDir])

  const openFile = useCallback((path: string) => {
    setView('preview')
    void loadFile(path)
    void revealPath(path)
  }, [loadFile, revealPath])

  useEffect(() => {
    const controller = new AbortController()
    controllerRef.current = controller
    void loadDir('')
    if (initialPath !== undefined) {
      void loadFile(initialPath)
      void revealPath(initialPath)
    }
    return () => {
      controller.abort()
      controllerRef.current = undefined
    }
  }, [initialPath, loadDir, loadFile, revealPath])

  const refresh = () => {
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setListings({})
    setExpanded((previous) => new Set(['', ...previous]))
    void loadDir('')
    for (const dir of expanded) {
      if (dir !== '') void loadDir(dir)
    }
    if (file !== undefined) void loadFile(file.path)
  }

  const highlighted = useMemo(() => {
    if (file?.status !== 'ready' || file.text === undefined) return undefined
    const language = highlightLanguageOf(file.path)
    if (language === undefined || file.text.length > HIGHLIGHT_LIMIT) return undefined
    try {
      return hljs.highlight(file.text, { language, ignoreIllegals: true }).value
    } catch {
      return undefined
    }
  }, [file])

  const lines = file?.status === 'ready' && file.text !== undefined ? file.text.split('\n') : []
  const openAncestors = file === undefined ? [] : ancestorsOf(file.path)
  const language = file === undefined ? 'Text' : languageLabel(file.path)

  const treeRows = (dir: string, depth: number): React.ReactNode[] => {
    const listing = listings[dir]
    if (listing === undefined || listing.status === 'loading') {
      return [
        <div className="sf-tree-status" key={`${dir}:loading`} style={{ paddingLeft: `${8 + depth * 16}px` }}>
          <span className="sf-spinner" aria-hidden="true" />
          <span>读取目录…</span>
        </div>,
      ]
    }
    if (listing.status === 'error') {
      return [
        <div className="sf-tree-status" key={`${dir}:error`} style={{ paddingLeft: `${8 + depth * 16}px` }} data-tone="danger">
          <Icon name="alert" size={13} />
          <span>{listing.error ?? '读取目录失败。'}</span>
          <Action icon="refresh" label="重新读取这个目录" onClick={() => void loadDir(dir)} />
        </div>,
      ]
    }
    const entries = listing.entries ?? []
    if (entries.length === 0) {
      return [
        <div className="sf-tree-status" key={`${dir}:empty`} style={{ paddingLeft: `${8 + depth * 16}px` }} data-tone="muted">
          空目录
        </div>,
      ]
    }
    const rows: React.ReactNode[] = []
    if (listing.truncated === true) {
      rows.push(
        <div className="sf-tree-status" key={`${dir}:truncated`} style={{ paddingLeft: `${8 + depth * 16}px` }} data-tone="warning">
          目录项超过宿主上限，只显示前 2000 项。
        </div>,
      )
    }
    for (const entry of entries) {
      const isOpen = expanded.has(entry.path)
      if (entry.directory) {
        rows.push(
          <button
            type="button"
            className="sf-tree-row"
            key={entry.path}
            style={{ paddingLeft: `${8 + depth * 16}px` }}
            onClick={() => {
              setExpanded((previous) => {
                const next = new Set(previous)
                if (next.has(entry.path)) next.delete(entry.path)
                else next.add(entry.path)
                return next
              })
              if (!isOpen && listings[entry.path] === undefined) void loadDir(entry.path)
            }}
            aria-expanded={isOpen}
          >
            <Icon name={isOpen ? 'chevron-down' : 'chevron-right'} size={13} />
            <Icon name="folder" size={14} />
            <span className="sf-tree-name">{entry.name}</span>
            {entry.link ? <Chip title="符号链接">链接</Chip> : null}
          </button>,
        )
        if (isOpen) rows.push(...treeRows(entry.path, depth + 1))
      } else {
        rows.push(
          <button
            type="button"
            className="sf-tree-row"
            key={entry.path}
            style={{ paddingLeft: `${8 + depth * 16}px` }}
            onClick={() => openFile(entry.path)}
            aria-current={file?.path === entry.path ? 'true' : undefined}
            data-active={file?.path === entry.path}
          >
            <span className="sf-tree-chevron" aria-hidden="true" />
            <Icon name={entry.link ? 'external' : 'file'} size={14} />
            <span className="sf-tree-name">{entry.name}</span>
          </button>,
        )
      }
    }
    return rows
  }

  return (
    <div className="sf-root sf-files">
      <div className="sf-toolbar">
        {view === 'preview' ? (
          <Action label="返回文件树" onClick={() => setView('tree')}>‹ 文件树</Action>
        ) : null}
        <nav className="sf-breadcrumb" aria-label="当前路径">
          {file === undefined ? (
            <span className="sf-breadcrumb-root">工作区</span>
          ) : (
            <>
              <button type="button" onClick={() => setView('tree')}>工作区</button>
              {openAncestors.map((dir) => (
                <span className="sf-breadcrumb-part" key={dir}>
                  <span className="sf-breadcrumb-sep">/</span>
                  <button
                    type="button"
                    onClick={() => {
                      setView('tree')
                      setExpanded((previous) => new Set(['', ...previous, ...ancestorsOf(`${dir}/x`)]))
                      void loadDir(dir)
                    }}
                  >
                    {dir.split('/').pop()}
                  </button>
                </span>
              ))}
              <span className="sf-breadcrumb-part">
                <span className="sf-breadcrumb-sep">/</span>
                <span className="sf-breadcrumb-current">{file.path.split(/[\\/]/).pop()}</span>
              </span>
            </>
          )}
        </nav>
        <div className="sf-toolbar-end">
          {file === undefined ? null : (
            <Action
              icon={copied === 'path' ? 'check' : 'copy'}
              label="复制文件路径"
              title={file.path}
              onClick={() => copy(file.path, 'path')}
            />
          )}
          <Action icon="refresh" label="刷新目录与文件" onClick={refresh} />
        </div>
      </div>

      {view === 'tree' ? (
        <div className="sf-card sf-tree" role="tree" aria-label="工作区文件">
          {treeRows('', 0)}
        </div>
      ) : (
        <div className="sf-card sf-preview">
          {file === undefined ? (
            <Empty icon="file" title="还没有选中文件" detail="从文件树里选一个文件，或用工具结果里的路径打开。" />
          ) : file.status === 'loading' ? (
            <Loading rows={6} label="正在读取文件" />
          ) : file.status === 'error' ? (
            <Failure message={file.error ?? '读取文件失败。'} onRetry={() => void loadFile(file.path)} />
          ) : (
            <>
              <div className="sf-preview-head">
                <span className="sf-preview-title" title={file.path}>
                  {file.path.split(/[\\/]/).pop()}
                </span>
                <Chip>{language}</Chip>
                <span className="sf-meta-text">{lines.length} 行</span>
                <span className="sf-meta-text">{file.text?.length ?? 0} 字符</span>
                <ReadOnly />
                <Action icon="file" label="引用到消息" disabled={!canReference} title="引用路径，不复制或上传文件内容" onClick={() => {
                  const store = useUIStore.getState()
                  store.addMention({ id: `workspace:${file.path}`, label: file.path.split(/[\\/]/).pop() ?? file.path, path: file.path, kind: 'file' })
                  window.dispatchEvent(new CustomEvent('studio:focus-composer'))
                  store.pushToast('文件路径已加入输入框', 'success')
                }}>引用到消息</Action>
                {highlighted === undefined && (file.text?.length ?? 0) > HIGHLIGHT_LIMIT ? (
                  <span className="sf-meta-text">文件较大，已关闭语法高亮</span>
                ) : null}
              </div>
              <div className="sf-code-scroll">
                <div className="sf-code-gutter" aria-hidden="true">
                  {lines.map((_line, index) => (
                    <span key={index}>{index + 1}</span>
                  ))}
                </div>
                {highlighted === undefined ? (
                  <pre className="sf-code-body"><code>{file.text}</code></pre>
                ) : (
                  <pre className="sf-code-body">
                    <code dangerouslySetInnerHTML={{ __html: highlighted }} />
                  </pre>
                )}
              </div>
            </>
          )}
        </div>
      )}

      <p className="sf-footnote">只读：宿主提供目录与文件读取，没有写入端点。单个文件上限 1 MiB。</p>
    </div>
  )
}
