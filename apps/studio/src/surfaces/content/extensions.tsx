import { useEffect, useRef, useState } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import {
  deleteMode,
  installPlugin,
  installPluginSpec,
  listModes,
  listPlugins,
  readMode,
  reloadPlugin,
  removePlugin,
  saveMode,
  setPluginEnabled,
  validateMode,
  type PluginRow,
  type PluginStatus,
} from '@new-harness/client-ui-core/harness-runtime'
import {
  blankModeDraft,
  draftFromContract,
  serializeModeDraft,
  setModeId,
} from '@new-harness/client-ui-core/mode-draft'
import { MODE_CAPABILITY_IDS } from '@new-harness/client-ui-core/types'
import type { ModeContract, ModeDetail, ModeIssue, ModeSummary } from '@new-harness/client-ui-core/types'
import { Icon } from '../../ui/icons'
import { useSurfaces, type SurfaceRenderProps } from '../../runtime/surfaces'
import { Action, Chip, Empty, Failure, Loading, ReadOnly, Section, errorText, useAsync, useCopy } from './shared'

/** 插件状态的中文标签与色调。 */
const PLUGIN_STATUS: Record<PluginStatus, { label: string; tone: 'success' | 'danger' | 'neutral' | 'warning' }> = {
  loaded: { label: '已加载', tone: 'success' },
  failed: { label: '加载失败', tone: 'danger' },
  disabled: { label: '已停用', tone: 'neutral' },
  blocked: { label: '依赖未满足', tone: 'warning' },
}

/** 模式 id 的形状，与服务端 `/^[a-z][a-z0-9-]*$/` 一致。 */
const MODE_ID_PATTERN = /^[a-z][a-z0-9-]*$/

/** 一个模式的编辑状态。 */
interface EditorState {
  /** 当前编辑的 id（新建时可改）。 */
  readonly id: string
  /** 是否是还没落盘的新模式。 */
  readonly isNew: boolean
  /** 文件内容。 */
  readonly content: string
  /** 已加载/已保存的基线；与 content 不同即「有未保存改动」。 */
  readonly baseline: string
  /** 已落盘模式的详情；新模式没有。 */
  readonly detail?: ModeDetail
}

/** 待确认的离开动作。 */
interface PendingLeave {
  readonly label: string
  readonly run: () => void
}

/** 把服务端错误文本里的字段路径拆出来，用于就地显示；拆不出就整条显示。 */
function splitIssue(message: string): ModeIssue {
  const match = /:\s+([A-Za-z][\w.-]*(?:\[\d+\])?(?:\.[\w-]+(?:\[\d+\])?)*)\s+/.exec(message)
  if (match === null) return { field: '', message }
  return { field: match[1], message }
}

/**
 * 建议一个复制出来的模式 id：优先 `<id>-copy`，被占用时加序号。
 * @param id - 源模式 id。
 * @param existing - 现有模式 id。
 * @returns 可用的新 id。
 */
function suggestCopyId(id: string, existing: readonly string[]): string {
  const base = MODE_ID_PATTERN.test(`${id}-copy`) ? `${id}-copy` : 'mode-copy'
  if (!existing.includes(base)) return base
  let index = 2
  while (existing.includes(`${base}-${index}`)) index += 1
  return `${base}-${index}`
}

/** 把模式契约写成一行摘要，供校验通过后就地展示。 */
function contractSummary(mode: ModeContract): string {
  const organization = mode.organization.kind === 'sequence'
    ? `sequence（${mode.organization.phases.map((phase) => `${phase.id}:${phase.organization.kind}`).join(' → ')}）`
    : mode.organization.kind
  const capabilities = MODE_CAPABILITY_IDS
    .filter((id) => mode.capabilities[id] !== undefined)
    .map((id) => `${id}${mode.capabilities[id]?.required === true ? '(必需)' : '(声明)'}`)
  return `组织：${organization} · 能力：${capabilities.length === 0 ? '未声明' : capabilities.join('、')}`
}

/**
 * 扩展表面：宿主插件的生命周期与模式文件的查看/编辑/校验/保存/删除。
 *
 * 插件只有宿主真正提供的五个动作（启用、停用、重载、安装、移除），不假造市场。
 * 模式是磁盘文件：内置模式只读、同名文件覆盖的模式可编辑；编辑的是文件原文，
 * 校验以服务端为准，未保存改动离开前要二次确认。
 */
export function ExtensionsSurface({ close }: SurfaceRenderProps) {
  const surfaces = useSurfaces()
  const plugins = useAsync<readonly PluginRow[]>((signal) => listPlugins(signal))
  const modes = useAsync<readonly ModeSummary[]>((signal) => listModes(signal))
  const { copied, copy } = useCopy()
  const alive = useRef(true)

  useEffect(() => () => {
    alive.current = false
  }, [])

  const [pluginBusy, setPluginBusy] = useState<string>()
  const [pluginErrors, setPluginErrors] = useState<Record<string, string | undefined>>({})
  const [pluginNotice, setPluginNotice] = useState<string>()
  const [installPath, setInstallPath] = useState('')
  const [installSpec, setInstallSpec] = useState('')
  const [installBusy, setInstallBusy] = useState<'path' | 'spec'>()
  const [installError, setInstallError] = useState<string>()
  const [confirmRemove, setConfirmRemove] = useState<string>()

  const [editor, setEditor] = useState<EditorState>()
  const editorRef = useRef<HTMLDivElement>(null)
  const issuesRef = useRef<HTMLDivElement>(null)
  const [editorLoading, setEditorLoading] = useState(false)
  const [editorError, setEditorError] = useState<string>()
  const [issues, setIssues] = useState<readonly ModeIssue[]>([])
  const [validated, setValidated] = useState<string>()
  const [modeBusy, setModeBusy] = useState<'validate' | 'save' | 'delete'>()
  const [modeNotice, setModeNotice] = useState<string>()
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [newId, setNewId] = useState('')
  const [newIdError, setNewIdError] = useState<string>()
  const [creating, setCreating] = useState(false)
  const [pendingLeave, setPendingLeave] = useState<PendingLeave>()

  const dirty = editor !== undefined && editor.content !== editor.baseline
  const dirtyRef = useRef(false)
  dirtyRef.current = dirty

  // 打开/复制/新建一个模式后，把编辑器滚进视线：列表较长时它可能在折叠线以下。
  useEffect(() => {
    if (editor === undefined) return
    editorRef.current?.scrollIntoView({ block: 'nearest' })
  }, [editor?.id, editor?.isNew])

  // 校验失败时把问题列表滚进视线：它在编辑器下方，不清屏也要能看见。
  useEffect(() => {
    if (issues.length === 0) return
    issuesRef.current?.scrollIntoView({ block: 'nearest' })
  }, [issues])

  const pluginRowError = (name: string): string | undefined => pluginErrors[name]

  const runPluginAction = async (name: string, action: 'enable' | 'disable' | 'reload' | 'remove'): Promise<void> => {
    setPluginBusy(`${name}:${action}`)
    setPluginErrors((previous) => ({ ...previous, [name]: undefined }))
    try {
      if (action === 'remove') await removePlugin(name)
      else if (action === 'reload') await reloadPlugin(name)
      else await setPluginEnabled(name, action === 'enable')
      plugins.reload()
      setPluginNotice(
        action === 'remove'
          ? `宿主已处理 ${name} 的移除请求，列表已刷新。`
          : action === 'reload'
            ? `已请求重载 ${name}，列表已刷新。`
            : `已${action === 'enable' ? '启用' : '停用'} ${name}，列表已刷新。`,
      )
      setConfirmRemove(undefined)
    } catch (error) {
      setPluginErrors((previous) => ({ ...previous, [name]: errorText(error) }))
    } finally {
      setPluginBusy(undefined)
    }
  }

  const install = async (kind: 'path' | 'spec'): Promise<void> => {
    setInstallBusy(kind)
    setInstallError(undefined)
    try {
      if (kind === 'path') await installPlugin(installPath)
      else await installPluginSpec(installSpec)
      setPluginNotice(kind === 'path' ? '安装请求已完成，列表已刷新。' : '从 registry 的安装请求已完成，列表已刷新。')
      if (kind === 'path') setInstallPath('')
      else setInstallSpec('')
      plugins.reload()
    } catch (error) {
      setInstallError(errorText(error))
    } finally {
      setInstallBusy(undefined)
    }
  }

  const applyDetail = (detail: ModeDetail, isNew = false): void => {
    setEditor({
      id: detail.id,
      isNew,
      content: detail.content,
      baseline: detail.content,
      detail,
    })
    setIssues([])
    setValidated(undefined)
    setModeNotice(undefined)
    setEditorError(undefined)
    setConfirmDelete(false)
  }

  const openMode = async (id: string): Promise<void> => {
    setEditorLoading(true)
    setEditorError(undefined)
    setIssues([])
    setValidated(undefined)
    try {
      const detail = await readMode(id)
      if (!alive.current) return
      applyDetail(detail, false)
    } catch (error) {
      if (!alive.current) return
      setEditor(undefined)
      setEditorError(errorText(error))
    } finally {
      if (alive.current) setEditorLoading(false)
    }
  }

  const startNewFrom = (id: string, content: string, isNew: boolean): void => {
    setEditor({ id, isNew, content, baseline: content })
    setIssues([])
    setValidated(undefined)
    setModeNotice(undefined)
    setEditorError(undefined)
    setConfirmDelete(false)
    setEditorLoading(false)
  }

  const beginNew = (): void => {
    const id = newId.trim()
    if (!MODE_ID_PATTERN.test(id)) {
      setNewIdError('id 必须是小写 kebab-case，例如 my-mode')
      return
    }
    const existing = (modes.data ?? []).map((mode) => mode.id)
    if (existing.includes(id)) {
      setNewIdError(`id ${id} 已经存在；用复制基于它改，或换一个 id。`)
      return
    }
    const content = serializeModeDraft(setModeId(blankModeDraft(id), id))
    setNewIdError(undefined)
    startNewFrom(id, content, true)
    setCreating(false)
  }

  const beginCopy = (source: ModeDetail): void => {
    const existing = (modes.data ?? []).map((mode) => mode.id)
    const id = suggestCopyId(source.id, existing)
    const content = serializeModeDraft(setModeId(draftFromContract(source), id))
    startNewFrom(id, content, true)
  }

  /** 有未保存改动时先问，否则直接执行。 */
  const requestLeave = (label: string, run: () => void): void => {
    if (dirty) {
      setPendingLeave({ label, run })
      return
    }
    run()
  }

  useEffect(() => {
    const intercept = (): boolean => {
      if (!dirtyRef.current) return false
      setPendingLeave({ label: '关闭扩展表面', run: close })
      return true
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (!intercept()) return
      event.preventDefault()
      // 表面栈的 Esc 监听是父组件的 effect，比这里晚注册；停掉它才能留下确认。
      event.stopImmediatePropagation()
    }
    const onClick = (event: MouseEvent): void => {
      if (!dirtyRef.current) return
      const target = event.target
      if (!(target instanceof Element)) return
      if (target.closest('.surface-close, .surface-backdrop') === null) return
      event.preventDefault()
      event.stopPropagation()
      setPendingLeave({ label: '关闭扩展表面', run: close })
    }
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('click', onClick, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('click', onClick, true)
    }
  }, [close])

  const validateDraft = async (): Promise<void> => {
    if (editor === undefined) return
    if (!MODE_ID_PATTERN.test(editor.id)) {
      setIssues([{ field: 'id', message: 'id 必须是小写 kebab-case，例如 my-mode' }])
      setValidated(undefined)
      return
    }
    setModeBusy('validate')
    setValidated(undefined)
    setModeNotice(undefined)
    try {
      const result = await validateMode(editor.id, editor.content)
      if (!alive.current) return
      if (result.ok && result.mode !== undefined) {
        setIssues([])
        setValidated(contractSummary(result.mode))
      } else {
        setIssues(result.issues.length === 0
          ? [{ field: '', message: '服务端没有给出校验结论。' }]
          : result.issues.map((issue) => (issue.field === '' ? splitIssue(issue.message) : issue)))
        setValidated(undefined)
      }
    } catch (error) {
      if (!alive.current) return
      setIssues([splitIssue(errorText(error))])
    } finally {
      if (alive.current) setModeBusy(undefined)
    }
  }

  const saveDraft = async (): Promise<void> => {
    if (editor === undefined) return
    if (!MODE_ID_PATTERN.test(editor.id)) {
      setIssues([{ field: 'id', message: 'id 必须是小写 kebab-case，例如 my-mode' }])
      return
    }
    setModeBusy('save')
    setModeNotice(undefined)
    try {
      await saveMode(editor.id, editor.content)
      if (!alive.current) return
      // 保存成功后读回磁盘上的正文作为新基线；读不回来就按刚提交的内容作基线，
      // 但不伪造「已读回」——保存本身已经成功。
      let detail: ModeDetail | undefined
      try {
        detail = await readMode(editor.id)
      } catch {
        detail = undefined
      }
      if (!alive.current) return
      setEditor(detail === undefined
        ? { ...editor, isNew: false, baseline: editor.content }
        : {
          id: detail.id,
          isNew: false,
          content: detail.content,
          baseline: detail.content,
          detail,
        })
      setIssues([])
      setValidated(undefined)
      setModeNotice(`已保存到宿主的 modes/${editor.id}.md。`)
      modes.reload()
      void useUIStore.getState().refreshModes()
    } catch (error) {
      if (!alive.current) return
      setIssues([splitIssue(errorText(error))])
    } finally {
      if (alive.current) setModeBusy(undefined)
    }
  }

  const removeDraft = async (): Promise<void> => {
    if (editor === undefined) return
    setModeBusy('delete')
    setModeNotice(undefined)
    try {
      const removed = await deleteMode(editor.id)
      if (!alive.current) return
      setConfirmDelete(false)
      setEditor(undefined)
      modes.reload()
      void useUIStore.getState().refreshModes()
      setModeNotice(removed
        ? `已删除宿主的 modes/${editor.id}.md。`
        : `服务端没有删除任何文件：${editor.id} 没有可删的文件（内置模式只读）。`)
    } catch (error) {
      if (!alive.current) return
      setIssues([splitIssue(errorText(error))])
    } finally {
      if (alive.current) setModeBusy(undefined)
    }
  }

  const selectedId = editor?.id
  const modeList = modes.data ?? []
  const pluginList = plugins.data ?? []

  const pluginRow = (plugin: PluginRow) => {
    const status = plugin.status === undefined ? undefined : PLUGIN_STATUS[plugin.status]
    const busyPrefix = `${plugin.name}:`
    const error = pluginRowError(plugin.name)
    return (
      <div className="sf-row sf-row-block" key={plugin.name}>
        <div className="sf-row-head">
          <span className="sf-row-body">
            <span className="sf-row-title">
              {plugin.name}
              {plugin.version === undefined ? null : <span className="sf-meta-text"> · v{plugin.version}</span>}
            </span>
            <span className="sf-row-meta">
              {status === undefined
                ? <Chip>状态未知</Chip>
                : <Chip tone={status.tone}>{status.label}</Chip>}
              {plugin.source === undefined
                ? <Chip>来源未报告</Chip>
                : <Chip>{plugin.source === 'installed' ? '已安装' : '开发副本'}</Chip>}
              {plugin.contentHash === undefined ? null : (
                <span className="sf-meta-text sf-mono" title={plugin.contentHash}>{plugin.contentHash.slice(0, 12)}</span>
              )}
            </span>
            {plugin.description === undefined ? null : <span className="sf-row-note">{plugin.description}</span>}
            {plugin.error === undefined ? null : <span className="sf-row-error">{plugin.error}</span>}
            {plugin.dependencies === undefined || Object.keys(plugin.dependencies).length === 0 ? null : (
              <span className="sf-meta-text">
                依赖：{Object.entries(plugin.dependencies).map(([name, range]) => `${name}@${range}`).join('、')}
              </span>
            )}
            {plugin.permissions === undefined ? null : (
              <span className="sf-meta-text">
                权限声明：{plugin.permissions.tools.length === 0 ? '无工具' : `工具 ${plugin.permissions.tools.join('、')}`}
                {plugin.permissions.services === undefined || plugin.permissions.services.length === 0
                ? ''
                : ` · 服务 ${plugin.permissions.services.join('、')}`}
              </span>
            )}
            {error === undefined ? null : <span className="sf-row-error" role="alert">{error}</span>}
            {confirmRemove === plugin.name ? (
              <span className="sf-confirm-inline">
                <span>移除 {plugin.name}？这会删掉已安装的工件。</span>
                <Action
                  tone="danger"
                  label={`确认移除 ${plugin.name}`}
                  busy={pluginBusy === `${busyPrefix}remove`}
                  onClick={() => void runPluginAction(plugin.name, 'remove')}
                >
                  确认移除
                </Action>
                <Action label="取消移除" onClick={() => setConfirmRemove(undefined)}>取消</Action>
              </span>
            ) : null}
          </span>
          <div className="sf-row-actions">
            <Action label={`查看 ${plugin.name} 详情与参数`} onClick={() => requestLeave('查看插件详情', () => surfaces.open('plugin-configuration', { name: plugin.name }))}>详情</Action>
            <Action
              icon={plugin.status === 'disabled' ? 'play' : 'lock'}
              label={plugin.status === 'disabled' ? `启用 ${plugin.name}` : `停用 ${plugin.name}`}
              busy={pluginBusy === `${busyPrefix}${plugin.status === 'disabled' ? 'enable' : 'disable'}`}
              onClick={() => void runPluginAction(plugin.name, plugin.status === 'disabled' ? 'enable' : 'disable')}
            />
            <Action
              icon="refresh"
              label={`重载 ${plugin.name}`}
              busy={pluginBusy === `${busyPrefix}reload`}
              onClick={() => void runPluginAction(plugin.name, 'reload')}
            />
            <Action
              icon="trash"
              tone="danger"
              label={`移除 ${plugin.name}`}
              disabled={confirmRemove === plugin.name}
              onClick={() => setConfirmRemove(plugin.name)}
            />
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="sf-root">
      {pendingLeave === undefined ? null : (
        <div className="sf-confirm" role="alertdialog" aria-label="未保存的改动">
          <Icon name="alert" size={15} />
          <p>
            模式 <code>{editor?.id}</code> 有未保存的改动，{pendingLeave.label}会丢掉它们。
          </p>
          <div className="sf-confirm-actions">
            <Action
              tone="danger"
              label="放弃改动并继续"
              onClick={() => {
                const action = pendingLeave
                setPendingLeave(undefined)
                setEditor((previous) => previous === undefined ? previous : { ...previous, baseline: previous.content })
                action.run()
              }}
            >
              放弃改动
            </Action>
            <Action label="继续编辑" onClick={() => setPendingLeave(undefined)}>继续编辑</Action>
          </div>
        </div>
      )}

      <Section
        title="宿主插件"
        hint={plugins.data === undefined ? undefined : `${pluginList.length} 个`}
        actions={<Action icon="refresh" label="刷新插件列表" busy={plugins.loading} onClick={plugins.reload} />}
      >
        {plugins.error === undefined ? null : <Failure message={plugins.error} onRetry={plugins.reload} />}
        {plugins.loading && plugins.data === undefined ? <Loading rows={3} label="正在读取插件" /> : null}
        {plugins.data === undefined ? null : pluginList.length === 0 ? (
          <Empty
            icon="extensions"
            title="宿主没有报告任何插件"
            detail="安装的插件会出现在这里；每张卡片只写宿主报告的状态、版本、依赖与权限声明。"
          />
        ) : (
          <div className="sf-card">{pluginList.map(pluginRow)}</div>
        )}

        <div className="sf-install">
          <div className="sf-install-row">
            <label className="sf-field">
              <span>从本地目录安装（path）</span>
              <input
                className="sf-input sf-mono"
                value={installPath}
                onChange={(event) => setInstallPath(event.target.value)}
                placeholder="例如 G:\\plugins\\hello"
                spellCheck={false}
              />
            </label>
            <Action
              icon="download"
              label="按路径安装插件"
              busy={installBusy === 'path'}
              disabled={installPath.trim() === ''}
              onClick={() => void install('path')}
            >
              安装
            </Action>
          </div>
          <div className="sf-install-row">
            <label className="sf-field">
              <span>从 registry 安装（spec）</span>
              <input
                className="sf-input sf-mono"
                value={installSpec}
                onChange={(event) => setInstallSpec(event.target.value)}
                placeholder="例如 @scope/plugin@1.2.0"
                spellCheck={false}
              />
            </label>
            <Action
              icon="download"
              label="按 spec 安装插件"
              busy={installBusy === 'spec'}
              disabled={installSpec.trim() === ''}
              onClick={() => void install('spec')}
            >
              安装
            </Action>
          </div>
          {installError === undefined ? null : <Failure message={installError} />}
          {pluginNotice === undefined ? null : <p className="sf-note" data-tone="success" role="status">{pluginNotice}</p>}
          <p className="sf-note">权限只是清单声明，不是安全边界；宿主只提供启用、停用、重载、安装、移除五个动作。</p>
        </div>
      </Section>

      <Section
        title="模式"
        hint={modes.data === undefined ? undefined : `${modeList.length} 个`}
        actions={(
          <>
            <Action icon="plus" label="新建模式" onClick={() => { setCreating(true); setNewIdError(undefined) }}>新建</Action>
            <Action
              icon="copy"
              label="复制当前模式"
              disabled={editor?.detail === undefined || editorLoading}
              onClick={() => {
                if (editor?.detail === undefined) return
                requestLeave('切换到这个副本', () => {
                  if (editor.detail !== undefined) beginCopy(editor.detail)
                })
              }}
            >
              复制
            </Action>
            <Action icon="refresh" label="刷新模式列表" busy={modes.loading} onClick={modes.reload} />
          </>
        )}
      >
        {modes.error === undefined ? null : <Failure message={modes.error} onRetry={modes.reload} />}
        {modes.loading && modes.data === undefined ? <Loading rows={3} label="正在读取模式" /> : null}
        {modes.data === undefined ? null : modeList.length === 0 ? (
          <Empty icon="extensions" title="宿主没有报告任何模式" detail="宿主的内置模式与 <home>/modes 下的文件都会列在这里。" />
        ) : (
          <div className="sf-card">
            {modeList.map((mode) => (
              <button
                type="button"
                className="sf-row sf-row-hit"
                key={mode.id}
                data-active={selectedId === mode.id}
                onClick={() => {
                  if (selectedId === mode.id) return
                  requestLeave(`切换到模式 ${mode.id}`, () => void openMode(mode.id))
                }}
              >
                <span className="sf-row-body">
                  <span className="sf-row-title sf-mono">{mode.id}</span>
                  <span className="sf-row-meta">
                    {mode.builtin ? <Chip><Icon name="lock" size={11} /> 内置只读</Chip> : <Chip tone="accent">文件模式 · 可编辑</Chip>}
                    {mode.description === undefined ? null : <span className="sf-meta-text">{mode.description}</span>}
                  </span>
                </span>
                <Icon name="chevron-right" size={14} />
              </button>
            ))}
          </div>
        )}

        {creating ? (
          <div className="sf-install-row sf-new-mode">
            <label className="sf-field">
              <span>新模式 id</span>
              <input
                className="sf-input sf-mono"
                value={newId}
                onChange={(event) => { setNewId(event.target.value); setNewIdError(undefined) }}
                placeholder="例如 my-mode"
                spellCheck={false}
                autoFocus
              />
              {newIdError === undefined ? null : <span className="sf-field-error">{newIdError}</span>}
            </label>
            <Action tone="primary" icon="plus" label="创建模式草稿" onClick={beginNew}>创建</Action>
            <Action label="取消新建" onClick={() => { setCreating(false); setNewIdError(undefined) }}>取消</Action>
          </div>
        ) : null}

        {editorError === undefined ? null : <Failure message={editorError} onRetry={() => { if (editor?.id !== undefined) void openMode(editor.id) }} />}
        {editorLoading ? <Loading rows={5} label="正在读取模式文件" /> : null}

        {!editorLoading && editor === undefined && modes.error === undefined && modes.data !== undefined ? (
          <p className="sf-note">选一个模式查看或编辑：内置模式只读，同名文件覆盖的模式可以直接改并保存。</p>
        ) : null}

        {!editorLoading && editor !== undefined ? (
          <div className="sf-editor-panel" ref={editorRef}>
            <div className="sf-editor-head">
              {editor.isNew ? (
                <label className="sf-field sf-field-inline">
                  <span>id</span>
                  <input
                    className="sf-input sf-mono"
                    value={editor.id}
                    onChange={(event) => setEditor({ ...editor, id: event.target.value })}
                    spellCheck={false}
                    aria-label="模式 id"
                  />
                </label>
              ) : (
                <span className="sf-editor-id sf-mono">{editor.id}</span>
              )}
              {editor.isNew ? (
                <Chip tone="accent">未保存的新模式</Chip>
              ) : editor.detail?.builtin === true ? (
                <ReadOnly />
              ) : (
                <Chip>可编辑文件</Chip>
              )}
              {dirty ? <Chip tone="warning">未保存</Chip> : null}
              <div className="sf-editor-actions">
                <Action icon="check" label="校验模式" busy={modeBusy === 'validate'} onClick={() => void validateDraft()}>校验</Action>
                {editor.detail?.builtin === true && !editor.isNew ? null : (
                  <Action
                    tone="primary"
                    icon="check"
                    label="保存模式"
                    busy={modeBusy === 'save'}
                    disabled={!dirty && !editor.isNew}
                    onClick={() => void saveDraft()}
                  >
                    保存
                  </Action>
                )}
                {editor.detail !== undefined && editor.detail.builtin === false && !editor.isNew ? (
                  confirmDelete ? (
                    <>
                      <Action tone="danger" label="确认删除模式文件" busy={modeBusy === 'delete'} onClick={() => void removeDraft()}>确认删除</Action>
                      <Action label="取消删除" onClick={() => setConfirmDelete(false)}>取消</Action>
                    </>
                  ) : (
                    <Action tone="danger" icon="trash" label="删除模式文件" onClick={() => setConfirmDelete(true)}>删除</Action>
                  )
                ) : null}
              </div>
            </div>

            {editor.detail?.builtin === true && !editor.isNew ? (
              <>
                <pre className="sf-pre sf-mode-read">{editor.content}</pre>
                <p className="sf-note">
                  内置模式没有可编辑的文件。复制一份会生成 <code>modes/{suggestCopyId(editor.id, modeList.map((mode) => mode.id))}.md</code> 的草稿，可改后保存。
                  <Action
                    icon={copied === 'builtin' ? 'check' : 'copy'}
                    label="复制内置模式内容"
                    onClick={() => copy(editor.content, 'builtin')}
                  >
                    复制内容
                  </Action>
                </p>
              </>
            ) : (
              <>
                <label className="sf-field">
                  <span>文件内容（YAML front matter + 正文）</span>
                  <textarea
                    className="sf-textarea sf-mono"
                    value={editor.content}
                    onChange={(event) => setEditor({ ...editor, content: event.target.value })}
                    spellCheck={false}
                    aria-label="模式文件内容"
                    rows={16}
                  />
                </label>
                <p className="sf-note">
                  保存走 <code>POST /api/modes</code>：服务端会按 id 写 <code>modes/{editor.id}.md</code> 并先校验。校验失败时下面的问题来自服务端原文。
                </p>
              </>
            )}

            {issues.length > 0 ? (
              <div className="sf-issues" role="alert" ref={issuesRef}>
                <p className="sf-issues-title">服务端报告的问题</p>
                <ul>
                  {issues.map((issue, index) => (
                    <li className="sf-issue" key={`${issue.field}:${index}`}>
                      {issue.field === '' ? null : <code className="sf-issue-field">{issue.field}</code>}
                      <span>{issue.message}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {validated === undefined ? null : (
              <p className="sf-note" data-tone="success" role="status">服务端校验通过：{validated}</p>
            )}
          </div>
        ) : null}

        {modeNotice === undefined ? null : (
          <p className="sf-note" data-tone="success" role="status">{modeNotice}</p>
        )}
      </Section>

      <p className="sf-footnote">
        插件来自宿主的 <code>/api/plugins</code>；模式来自 <code>/api/modes</code>，文件落在 <code>&lt;harness home&gt;/modes/&lt;id&gt;.md</code>。
      </p>
    </div>
  )
}
