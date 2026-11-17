import { useEffect, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  Cpu,
  File as FileIcon,
  FileImage,
  FolderOpen,
  ListTree,
  Loader2,
  Paperclip,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Slash,
  Square,
  X,
  Zap,
} from 'lucide-react'
import { useUIStore } from '../../lib/store'
import { cn, compactNumber, flattenFiles } from '../../lib/format'
import { modKey } from '../../lib/platform'
import type { Attachment, Effort, Mention, PermissionMode } from '../../types'
import { Menu, MenuItem } from '../ui/Logo'

type MenuName = 'attach' | 'mention' | 'slash' | 'model' | 'effort' | 'permission' | null

const effortOptions: Array<{ id: Effort; label: string; desc: string }> = [
  { id: 'low', label: '低', desc: '快速回复，少思考' },
  { id: 'medium', label: '中', desc: '平衡速度与质量' },
  { id: 'high', label: '高', desc: '更多推理，适合复杂改动' },
]

const permissionOptions: Array<{ id: PermissionMode; label: string; desc: string; icon: typeof Shield }> = [
  { id: 'ask', label: '每次询问', desc: '执行命令前停下来确认', icon: Shield },
  { id: 'auto', label: '仅风险操作', desc: '只读工具自动放行，写入与网络仍需批准', icon: ShieldCheck },
  { id: 'full', label: '完全访问', desc: '不再询问，直接执行', icon: ShieldAlert },
]

const slashCommands = [
  { command: '/plan', label: '计划模式', desc: '先拆解目标，产出可审阅的执行计划' },
  { command: '/compact', label: '压缩上下文', desc: '保留结论，压缩较早的对话与工具输出' },
  { command: '/review', label: '审查变更', desc: '按风险等级检查当前 diff 与缺失的测试' },
  { command: '/test', label: '运行测试', desc: '执行相关测试并附上失败用例' },
  { command: '/init', label: '初始化项目', desc: '生成 AGENTS.md 与项目级规则' },
  { command: '/export', label: '导出会话', desc: '把当前会话导出为 Markdown' },
]

export function Composer({
  showJump = false,
  onJump,
}: {
  showJump?: boolean
  onJump?: () => void
} = {}) {
  const sessions = useUIStore((state) => state.sessions)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const models = useUIStore((state) => state.models)
  const files = useUIStore((state) => state.files)
  const draft = useUIStore((state) => state.composerDraft)
  const attachments = useUIStore((state) => state.composerAttachments)
  const mentions = useUIStore((state) => state.composerMentions)
  const planMode = useUIStore((state) => state.planMode)
  const setDraft = useUIStore((state) => state.setComposerDraft)
  const addAttachment = useUIStore((state) => state.addAttachment)
  const removeAttachment = useUIStore((state) => state.removeAttachment)
  const addMention = useUIStore((state) => state.addMention)
  const removeMention = useUIStore((state) => state.removeMention)
  const setPlanMode = useUIStore((state) => state.setPlanMode)
  const setModel = useUIStore((state) => state.setModel)
  const setEffort = useUIStore((state) => state.setEffort)
  const setPermission = useUIStore((state) => state.setPermission)
  const sendMessage = useUIStore((state) => state.sendMessage)
  const stopRun = useUIStore((state) => state.stopRun)
  const compactContext = useUIStore((state) => state.compactContext)
  const pushToast = useUIStore((state) => state.pushToast)

  const session = sessions.find((entry) => entry.id === activeSessionId)
  const [menu, setMenu] = useState<MenuName>(null)
  const [menuIndex, setMenuIndex] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [now, setNow] = useState(Date.now())
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const onFocus = () => textareaRef.current?.focus()
    window.addEventListener('harness:focus-composer', onFocus)
    return () => window.removeEventListener('harness:focus-composer', onFocus)
  }, [])

  useEffect(() => {
    if (!session || session.messages.length > 0) return
    const frame = requestAnimationFrame(() => textareaRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [activeSessionId, session?.messages.length])

  useEffect(() => {
    setMenuIndex(0)
  }, [menu])

  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = '0px'
    el.style.height = `${Math.min(210, Math.max(52, el.scrollHeight))}px`
  }, [draft])

  useEffect(() => {
    if (session?.status !== 'running') return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [session?.status])

  if (!session) return null

  const model = models.find((entry) => entry.id === session.model)
  const running = session.status === 'running'
  const waiting = session.status === 'waiting'
  const pendingQuestion = session.messages.some(
    (item) => item.kind === 'question' && item.question.status === 'pending',
  )
  const disabled = (waiting && !pendingQuestion) || (!draft.trim() && attachments.length === 0)
  const doneSteps = session.plan?.steps.filter((step) => step.status === 'done').length ?? 0
  const totalSteps = session.plan?.steps.length ?? 0
  const elapsed = session.runStartedAt ? Math.max(0, Math.floor((now - session.runStartedAt) / 1000)) : 0
  const elapsedLabel = `${String(Math.floor(elapsed / 60)).padStart(2, '0')}:${String(elapsed % 60).padStart(2, '0')}`
  const contextPercent = Math.round((session.contextUsed / session.contextWindow) * 100)
  const mentionFiles = flattenFiles(files)
    .filter((node) => node.type === 'file')
    .slice(0, 20)

  const handleFiles = (fileList: FileList | null) => {
    if (!fileList) return
    Array.from(fileList).forEach((file) => {
      const attachment: Attachment = {
        id: `att-${Math.random().toString(36).slice(2, 8)}`,
        name: file.name,
        kind: file.type.startsWith('image/') ? 'image' : 'file',
        size: file.size > 1024 * 1024 ? `${(file.size / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(file.size / 1024))} KB`,
      }
      addAttachment(attachment)
    })
    pushToast('已添加附件到当前消息', 'success')
  }

  const submit = () => {
    if (running) {
      stopRun(session.id)
      return
    }
    if (waiting && !pendingQuestion) {
      pushToast('先处理待批准的请求', 'warning')
      return
    }
    if (!draft.trim() && attachments.length === 0) return
    sendMessage()
    const store = useUIStore.getState()
    store.toasts.slice().forEach((toast) => store.dismissToast(toast.id))
    setMenu(null)
    requestAnimationFrame(() => textareaRef.current?.focus())
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape') {
      setMenu(null)
      return
    }
    if ((menu === 'slash' || menu === 'mention') && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      const length = menu === 'slash' ? slashCommands.length : mentionFiles.length
      if (length === 0) return
      setMenuIndex((current) => (current + (event.key === 'ArrowDown' ? 1 : -1) + length) % length)
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      if (running) return
      if (menu === 'slash') {
        const command = slashCommands[menuIndex]
        if (command) insertSlash(command.command)
        return
      }
      if (menu === 'mention') {
        const file = mentionFiles[menuIndex]
        if (file) quoteMention(file.path)
        return
      }
      if (menu) {
        setMenu(null)
        return
      }
      submit()
    }
  }

  const insertSlash = (command: string) => {
    if (command === '/compact') {
      compactContext()
      setDraft('')
      setMenu(null)
      return
    }
    if (command === '/plan') setPlanMode(true)
    setDraft(`${command} `)
    setMenu(null)
    requestAnimationFrame(() => textareaRef.current?.focus())
  }

  const addWorkspaceFile = (path: string) => {
    const node = flattenFiles(files).find((entry) => entry.path === path)
    if (!node) return
    addAttachment({
      id: `att-${Math.random().toString(36).slice(2, 8)}`,
      name: node.name,
      kind: 'file',
      path: node.path,
      size: `${Math.max(1, Math.round((node.content?.length ?? 0) / 1024))} KB`,
    })
    setMenu(null)
  }

  const quoteMention = (path: string) => {
    const node = flattenFiles(files).find((entry) => entry.path === path)
    if (!node) return
    const mention: Mention = {
      id: `m-${Math.random().toString(36).slice(2, 8)}`,
      label: node.name,
      path: node.path,
      kind: 'file',
    }
    addMention(mention)
    setMenu(null)
    requestAnimationFrame(() => textareaRef.current?.focus())
  }

  return (
    <div className="composer-dock" data-waiting={waiting}>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: 'none' }}
        onChange={(event) => {
          handleFiles(event.target.files)
          event.target.value = ''
        }}
      />

      <div className="composer-wrap">
        {waiting && (
          <div className="composer-alert" role="status">
            <ShieldAlert size={13} />
            <span>Harness 正在等待你的批准或选择</span>
            <button
              type="button"
              onClick={() => {
                const target = document.querySelector('.approval-card:not(.resolved), .question-card:not([data-answered="true"])')
                target?.scrollIntoView({ behavior: 'smooth', block: 'center' })
              }}
            >
              查看请求
            </button>
          </div>
        )}

        <div
          className={cn('composer', planMode && 'plan-mode', dragging && 'dragging')}
          onDragOver={(event) => {
            event.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault()
            setDragging(false)
            handleFiles(event.dataTransfer.files)
          }}
        >
          {(attachments.length > 0 || mentions.length > 0) && (
            <div className="composer-context">
              {mentions.map((mention) => (
                <span className="context-chip mention" key={mention.id}>
                  <AtSign size={10} />
                  {mention.label}
                  <button type="button" onClick={() => removeMention(mention.id)} aria-label="移除引用">
                    <X size={9} />
                  </button>
                </span>
              ))}
              {attachments.map((attachment) => (
                <span className="context-chip" key={attachment.id}>
                  {attachment.kind === 'image' ? <FileImage size={10} /> : <FileIcon size={10} />}
                  {attachment.name}
                  {attachment.size && <span className="context-size mono">{attachment.size}</span>}
                  <button type="button" onClick={() => removeAttachment(attachment.id)} aria-label="移除附件">
                    <X size={9} />
                  </button>
                </span>
              ))}
            </div>
          )}

          <textarea
            ref={textareaRef}
            className="composer-input"
            value={draft}
            rows={1}
            disabled={waiting && !pendingQuestion}
            placeholder={
              waiting
                ? pendingQuestion
                  ? '回答 Harness 的问题…'
                  : '等待批准或选择后继续…'
                : planMode
                  ? '描述目标，Harness 会先给出计划…'
                  : '给 Harness 下达任务…'
            }
            onChange={(event) => {
              const value = event.target.value
              setDraft(value)
              if (value === '/') setMenu('slash')
              if (value.endsWith('@') && !value.includes('@ ', value.length - 2)) setMenu('mention')
            }}
            onKeyDown={onKeyDown}
            aria-label="消息输入"
            aria-disabled={waiting && !pendingQuestion}
          />

          {running && (
            <div className="composer-runner">
              <Loader2 size={12} className="spin" />
              <span>Harness 正在执行</span>
              {totalSteps > 0 && (
                <span className="mono">
                  {doneSteps}/{totalSteps}
                </span>
              )}
              <span className="mono">{elapsedLabel}</span>
            </div>
          )}

          <div className="composer-bar">
            <div className="composer-tools">
              <div className="menu-anchor">
                <button
                  type="button"
                  className="composer-tool"
                  data-active={menu === 'attach'}
                  disabled={waiting}
                  onClick={() => setMenu(menu === 'attach' ? null : 'attach')}
                  aria-label="添加附件"
                >
                  <Paperclip size={15} />
                </button>
                <Menu open={menu === 'attach'} onClose={() => setMenu(null)} align="left" up width={238}>
                  <div className="menu-label">添加上下文</div>
                  <MenuItem icon={<FolderOpen size={14} />} onClick={() => fileInputRef.current?.click()}>
                    浏览本地文件…
                  </MenuItem>
                  {session.changes.slice(0, 3).map((change) => (
                    <MenuItem
                      key={change.path}
                      icon={<FileIcon size={14} />}
                      onClick={() => addWorkspaceFile(change.path)}
                    >
                      {change.path.split('/').pop()}
                    </MenuItem>
                  ))}
                  <div className="menu-sep" />
                  <MenuItem icon={<FileImage size={14} />} onClick={() => {
                    addAttachment({ id: `att-${Date.now()}`, name: 'screenshot.png', kind: 'image', size: '286 KB' })
                    setMenu(null)
                  }}>
                    粘贴截图
                  </MenuItem>
                </Menu>
              </div>

              <div className="menu-anchor">
                <button
                  type="button"
                  className="composer-tool"
                  data-active={menu === 'mention'}
                  disabled={waiting}
                  onClick={() => setMenu(menu === 'mention' ? null : 'mention')}
                  aria-label="引用文件"
                >
                  <AtSign size={15} />
                </button>
                <Menu
                  open={menu === 'mention'}
                  onClose={() => setMenu(null)}
                  align="left"
                  up
                  width={286}
                  className="composer-menu mention-menu"
                >
                  <div className="menu-label">引用工作区文件</div>
                  <div className="menu-scroll">
                    {mentionFiles.map((file, index) => (
                      <MenuItem
                        key={file.id}
                        icon={<FileIcon size={14} />}
                        hint={file.path.split('/').slice(-2, -1)[0]}
                        active={index === menuIndex}
                        onClick={() => quoteMention(file.path)}
                      >
                        {file.name}
                      </MenuItem>
                    ))}
                  </div>
                  <div className="menu-sep" />
                  <MenuItem icon={<FolderOpen size={14} />} onClick={() => {
                    setMenu(null)
                    useUIStore.getState().setView('files')
                  }}>
                    浏览全部文件
                  </MenuItem>
                  <div className="menu-foot">↑↓ 选择 · ↵ 打开 · esc 关闭</div>
                </Menu>
              </div>

              <div className="menu-anchor">
                <button
                  type="button"
                  className="composer-tool"
                  data-active={menu === 'slash'}
                  onClick={() => setMenu(menu === 'slash' ? null : 'slash')}
                  aria-label="斜杠命令"
                >
                  <Slash size={14} />
                </button>
                <Menu
                  open={menu === 'slash'}
                  onClose={() => setMenu(null)}
                  align="left"
                  up
                  width={300}
                  className="composer-menu slash-menu"
                >
                  <div className="menu-label">命令</div>
                  {slashCommands.map((command, index) => (
                    <button
                      type="button"
                      className="menu-item command-item"
                      key={command.command}
                      data-active={index === menuIndex}
                      onClick={() => insertSlash(command.command)}
                    >
                      <span className="command-name mono">{command.command}</span>
                      <span className="command-desc">{command.desc}</span>
                    </button>
                  ))}
                  <div className="menu-foot">↑↓ 选择 · ↵ 打开 · esc 关闭</div>
                </Menu>
              </div>

              <button
                type="button"
                className="composer-toggle"
                data-active={planMode}
                disabled={waiting}
                onClick={() => setPlanMode(!planMode)}
                title="计划模式：先产出计划，批准后再执行"
              >
                <ListTree size={14} />
                计划
                {planMode && <Check size={10} />}
              </button>
            </div>

            <div className="composer-run">
              <div className="menu-anchor">
                <button
                  type="button"
                  className="composer-pill"
                  disabled={waiting}
                  onClick={() => setMenu(menu === 'model' ? null : 'model')}
                >
                  <Cpu size={12} />
                  {model ? (
                    <>
                      <span className="model-full">{model.name}</span>
                      <span className="model-short">{model.name.replace('DeepSeek ', '')}</span>
                    </>
                  ) : (
                    <span>模型</span>
                  )}
                  <ChevronDown size={10} />
                </button>
                <Menu
                  open={menu === 'model'}
                  onClose={() => setMenu(null)}
                  align="right"
                  up
                  width={296}
                  className="model-menu"
                >
                  <div className="menu-label">模型</div>
                  {models.map((entry) => (
                    <button
                      type="button"
                      className={cn('menu-item model-item', entry.id === session.model && 'selected')}
                      key={entry.id}
                      disabled={!entry.enabled}
                      onClick={() => {
                        setModel(entry.id)
                        setMenu(null)
                      }}
                    >
                      <span className="model-provider">{entry.provider.slice(0, 1)}</span>
                      <span className="model-text">
                        <span className="model-name">{entry.name}</span>
                        <span className="model-meta mono">
                          {compactNumber(entry.context)} ctx · ${entry.priceIn}/${entry.priceOut}
                        </span>
                      </span>
                      {entry.id === session.model ? (
                        <Check size={13} className="menu-check" />
                      ) : !entry.enabled ? (
                        <span className="model-off">未启用</span>
                      ) : null}
                    </button>
                  ))}
                </Menu>
              </div>

              <div className="menu-anchor">
                <button
                  type="button"
                  className="composer-pill"
                  disabled={waiting}
                  onClick={() => setMenu(menu === 'effort' ? null : 'effort')}
                >
                  <Zap size={11} />
                  {effortOptions.find((option) => option.id === session.effort)?.label ?? '中'}
                  <ChevronDown size={10} />
                </button>
                <Menu open={menu === 'effort'} onClose={() => setMenu(null)} align="right" up width={220}>
                  <div className="menu-label">推理强度</div>
                  {effortOptions.map((option) => (
                    <button
                      type="button"
                      className="menu-item setting-item"
                      key={option.id}
                      onClick={() => {
                        setEffort(option.id)
                        setMenu(null)
                      }}
                    >
                      <span className="setting-dot" data-active={session.effort === option.id} />
                      <span className="setting-text">
                        <b>{option.label}</b>
                        <span>{option.desc}</span>
                      </span>
                      {session.effort === option.id && <Check size={13} className="menu-check" />}
                    </button>
                  ))}
                </Menu>
              </div>

              <div className="menu-anchor">
                <button
                  type="button"
                  className={cn('composer-pill', session.permission === 'full' && 'danger')}
                  disabled={waiting}
                  onClick={() => setMenu(menu === 'permission' ? null : 'permission')}
                >
                  {session.permission === 'ask' ? (
                    <Shield size={12} />
                  ) : session.permission === 'auto' ? (
                    <ShieldCheck size={12} />
                  ) : (
                    <ShieldAlert size={12} />
                  )}
                  {permissionOptions.find((option) => option.id === session.permission)?.label}
                  <ChevronDown size={10} />
                </button>
                <Menu open={menu === 'permission'} onClose={() => setMenu(null)} align="right" up width={258}>
                  <div className="menu-label">权限模式</div>
                  {permissionOptions.map((option) => {
                    const Icon = option.icon
                    return (
                      <button
                        type="button"
                        className="menu-item setting-item"
                        key={option.id}
                        onClick={() => {
                          setPermission(option.id)
                          setMenu(null)
                        }}
                      >
                        <Icon size={14} />
                        <span className="setting-text">
                          <b>{option.label}</b>
                          <span>{option.desc}</span>
                        </span>
                        {session.permission === option.id && <Check size={13} className="menu-check" />}
                      </button>
                    )
                  })}
                </Menu>
              </div>

              <button
                type="button"
                className={cn('send-btn', running ? 'stop' : planMode && 'plan')}
                onClick={submit}
                disabled={!running && disabled}
                aria-label={running ? '停止运行' : '发送消息'}
              >
                {running ? <Square size={11} fill="currentColor" /> : <ArrowUp size={16} strokeWidth={2.2} />}
              </button>
            </div>
          </div>
        </div>

        <div className="composer-hints">
          <div className="composer-hints-left">
            <span>
              <span className="kbd">↵</span> 发送
            </span>
            <span>
              <span className="kbd">⇧↵</span> 换行
            </span>
            <span className="composer-context-meter" title={`上下文占用 ${contextPercent}%`}>
              <span className="meter">
                <i style={{ width: `${Math.min(100, contextPercent)}%` }} />
              </span>
              上下文 {contextPercent}%
            </span>
            {showJump && onJump && (
              <button type="button" className="hint-jump" onClick={onJump}>
                <ArrowDown size={11} /> 回到最新
              </button>
            )}
          </div>
          <div className="composer-hints-right">
            {planMode && <span className="plan-hint">计划模式 · 批准后再执行</span>}
            <span className="mono">{modKey('K')}</span>
          </div>
        </div>
      </div>
    </div>
  )
}
