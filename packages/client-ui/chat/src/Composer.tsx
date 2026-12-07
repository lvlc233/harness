import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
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
  ListChecks,
  Paperclip,
  ShieldAlert,
  Square,
  Workflow,
  X,
  Zap,
} from 'lucide-react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { cn, compactNumber, flattenFiles } from '@new-harness/client-ui-core/format'
import { formatAttachmentBytes } from '@new-harness/client-ui-core/attachments'
import { uploadFileAttachment, uploadImageAttachment } from '@new-harness/client-ui-core/harness-runtime'
import type { Effort, Mention } from '@new-harness/client-ui-core/types'
import type { WorkbenchProjection } from '@new-harness/client-ui-core/workbench'
import { Menu, MenuItem } from '@new-harness/client-ui-kit/Logo'
import { AttachmentThumb } from './AttachmentImage'

type MenuName = 'attach' | 'mention' | 'model' | 'effort' | 'mode' | null

const effortOptions: Array<{ id: Effort; label: string; desc: string }> = [
  { id: 'low', label: '低', desc: '快速回复，少思考' },
  { id: 'medium', label: '中', desc: '平衡速度与质量' },
  { id: 'high', label: '高', desc: '更多推理，适合复杂改动' },
]

// 无会话（hero 首屏）时还没有 session 承载运行配置；store 用 draft* 记住这些
// 选择，并在首条消息创建会话时写进服务端运行，所以这里按草稿值展示且可编辑。

export function Composer({
  workbench,
  showJump = false,
  onJump,
}: {
  /** 工作台投影；直接挂载（测试）时不传，输入器只保留模型与发送这类宿主级配置。 */
  workbench?: WorkbenchProjection
  showJump?: boolean
  onJump?: () => void
} = {}) {
  const sessions = useUIStore((state) => state.sessions)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const models = useUIStore((state) => state.models)
  const modes = useUIStore((state) => state.modes)
  const modesLoaded = useUIStore((state) => state.modesLoaded)
  const modesError = useUIStore((state) => state.modesError)
  const refreshModes = useUIStore((state) => state.refreshModes)
  const files = useUIStore((state) => state.files)
  const draft = useUIStore((state) => state.composerDraft)
  const attachments = useUIStore((state) => state.composerAttachments)
  const mentions = useUIStore((state) => state.composerMentions)
  const draftModel = useUIStore((state) => state.draftModel)
  const draftEffort = useUIStore((state) => state.draftEffort)
  const draftMode = useUIStore((state) => state.draftMode)
  const draftPlan = useUIStore((state) => state.draftPlan)
  const setDraft = useUIStore((state) => state.setComposerDraft)
  const addAttachment = useUIStore((state) => state.addAttachment)
  const removeAttachment = useUIStore((state) => state.removeAttachment)
  const addMention = useUIStore((state) => state.addMention)
  const removeMention = useUIStore((state) => state.removeMention)
  const setModel = useUIStore((state) => state.setModel)
  const setEffort = useUIStore((state) => state.setEffort)
  const setDraftMode = useUIStore((state) => state.setDraftMode)
  const sendMessage = useUIStore((state) => state.sendMessage)
  const stopRun = useUIStore((state) => state.stopRun)
  const pushToast = useUIStore((state) => state.pushToast)

  const session = sessions.find((entry) => entry.id === activeSessionId)
  // 没有 activeSession 时是 hero 首屏：输入框仍然可用，store 会在首条消息时建会话。
  const hero = !session
  const [menu, setMenu] = useState<MenuName>(null)
  const [menuIndex, setMenuIndex] = useState(0)
  const [dragging, setDragging] = useState(false)
  // 自绘 placeholder 的显示条件要用渲染态；composingRef 只给量高 effect 用。
  const [composing, setComposing] = useState(false)
  // 覆盖层要跟 textarea 文本逐像素对齐，而 .composer-input 的字体/行高/padding
  // 由 chat.css 管（含窄屏 16px 覆盖），所以直接抄 textarea 的计算样式。
  const [inputTextStyle, setInputTextStyle] = useState<CSSProperties | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  // IME 组合输入期间不要量高：height=0 的测量会强制重排并把内部滚动钳到 0，
  // 组合串和候选框会因此抖动。组合结束在 onCompositionEnd 里补量一次。
  const composingRef = useRef(false)

  const measureHeight = () => {
    const el = textareaRef.current
    if (!el) return
    if (el.value.length === 0) {
      // 空草稿交给 CSS 的 min-height；不写死高度，也就不用走 height=0 的强制重排。
      el.style.height = ''
      return
    }
    const { scrollTop, selectionStart, value } = el
    const atCaretEnd = document.activeElement === el && selectionStart === value.length
    el.style.height = '0px'
    el.style.height = `${Math.min(210, Math.max(52, el.scrollHeight))}px`
    // 光标在末尾时贴到底部，避免光标已经跑到可见区域外。
    el.scrollTop = atCaretEnd ? el.scrollHeight : scrollTop
  }

  const focusInput = (caret: 'start' | 'end') => {
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      // 空草稿钉在起点；已有文本一律落到末尾。placeholder 和插入点画在同一行，
      // 只要空输入的插入点不是 0，光标就会落在 placeholder 文字右侧。
      const at = caret === 'end' || el.value.length > 0 ? el.value.length : 0
      el.setSelectionRange(at, at)
      el.scrollLeft = 0
    })
  }

  useEffect(() => {
    const onFocus = () => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      const at = el.value.length
      el.setSelectionRange(at, at)
      el.scrollLeft = 0
    }
    window.addEventListener('harness:focus-composer', onFocus)
    return () => window.removeEventListener('harness:focus-composer', onFocus)
  }, [])

  useEffect(() => {
    if (session && session.messages.length > 0) return
    const frame = requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      // 新建会话 / 切换会话 / hero 首屏自动聚焦时，浏览器可能沿用上一轮的
      // selection（例如发送后仍有残留偏移），这里显式给一个确定位置：
      // 空草稿在起点，带草稿在末尾。
      const at = el.value.length
      el.setSelectionRange(at, at)
      el.scrollLeft = 0
    })
    return () => cancelAnimationFrame(frame)
  }, [activeSessionId, session?.messages.length])

  useEffect(() => {
    setMenuIndex(0)
  }, [menu])

  useEffect(() => {
    if (composingRef.current) return
    measureHeight()
  }, [draft])

  useLayoutEffect(() => {
    const sync = () => {
      const el = textareaRef.current
      if (!el) return
      const cs = getComputedStyle(el)
      setInputTextStyle({
        fontFamily: cs.fontFamily,
        fontSize: cs.fontSize,
        lineHeight: cs.lineHeight,
        padding: cs.padding,
      })
    }
    sync()
    window.addEventListener('resize', sync)
    return () => window.removeEventListener('resize', sync)
  }, [])

  const model = session
    ? models.find((entry) => entry.id === session.model)
    : (models.find((entry) => entry.id === draftModel)
      ?? models.find((entry) => entry.isDefault)
      ?? models[0])
  const effort: Effort = session?.effort ?? draftEffort
  const running = session?.status === 'running'
  const waiting = session?.status === 'waiting'
  // 输入器控件全部来自工作台投影：这里不再自己判断组织方式。
  const controls = workbench?.composer
  const mode = session?.mode ?? workbench?.mode
  const pendingQuestion = session?.messages.some(
    (item) => item.kind === 'question' && item.question.status === 'pending',
  ) ?? false
  const disabled = (waiting && !pendingQuestion) || (!draft.trim() && attachments.length === 0)
  const mentionFiles = flattenFiles(files).filter((node) => node.type === 'file').slice(0, 20)

  const browseWorkspaceFiles = () => {
    setMenu(null)
    useUIStore.getState().setView('files')
  }
  const placeholderText = waiting
    ? pendingQuestion
      ? '回答 Harness 的问题…'
      : '等待批准或选择后继续…'
    : '给 Harness 下达任务…'
  // 不再用 textarea 原生 placeholder：有输入法时浏览器会把插入点画到 placeholder
  // 文本之后。改成覆盖层自己画，空草稿且非 IME 组合时才显示。
  const showPlaceholder = draft.length === 0 && !composing

  /**
   * 把 File 读成标准 base64（不带 `data:` 前缀）；后端附件接口只收这个形状。
   * @param file - 浏览器选中的文件。
   * @returns base64 文本。
   */
  const readBase64 = (file: File): Promise<string> => new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'))
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      if (comma < 0) {
        reject(new Error('读取文件失败'))
        return
      }
      resolve(result.slice(comma + 1))
    }
    reader.readAsDataURL(file)
  })

  /**
   * 取图片文件的 MIME；部分拖拽来源不给 `type`，按扩展名兜底。只认附件服务
   * 白名单里的四种光栅图，其余（包括 svg 等非光栅图）按文件走文件路径。
   * @param file - 浏览器选中的文件。
   * @returns 后端认识的图片 MIME，或空串。
   */
  const imageMediaTypeOf = (file: File): string => {
    const supported = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
    if (supported.includes(file.type)) return file.type
    const extension = file.name.split('.').pop()?.toLowerCase()
    if (extension === 'png') return 'image/png'
    if (extension === 'jpg' || extension === 'jpeg') return 'image/jpeg'
    if (extension === 'webp') return 'image/webp'
    if (extension === 'gif') return 'image/gif'
    return ''
  }

  /**
   * 取非图片文件的 MIME；浏览器没给 `type` 时退回二进制流，后端只要求
   * `type/subtype` 形状。
   * @param file - 浏览器选中的文件。
   * @returns 交给附件接口的 mediaType。
   */
  const fileMediaTypeOf = (file: File): string => {
    const mediaType = file.type.trim().toLowerCase()
    if (/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mediaType)) return mediaType
    return 'application/octet-stream'
  }

  /**
   * 处理选择/拖入的文件：图片先上传成内容寻址引用，非图片也走同一附件体系
   * （`kind: 'file'`）上传，成功后显示文件 chip；上传失败只提示，不假装成功。
   * @param fileList - 浏览器给出的文件列表。
   */
  const handleFiles = async (fileList: FileList | null) => {
    if (!fileList) return
    for (const file of Array.from(fileList)) {
      const imageType = imageMediaTypeOf(file)
      if (imageType === '') {
        pushToast(`正在上传 ${file.name}…`, 'info')
        try {
          const data = await readBase64(file)
          const ref = await uploadFileAttachment({
            mediaType: fileMediaTypeOf(file),
            data,
            name: file.name,
          })
          addAttachment({
            id: ref.id,
            name: file.name,
            kind: 'file',
            size: formatAttachmentBytes(ref.size),
            fileRef: ref,
          })
          pushToast(`已添加文件 ${file.name}`, 'success')
        } catch (error) {
          pushToast(
            `文件上传失败：${error instanceof Error ? error.message : String(error)}`,
            'error',
          )
        }
        continue
      }
      pushToast(`正在上传 ${file.name}…`, 'info')
      try {
        const data = await readBase64(file)
        const ref = await uploadImageAttachment({ mediaType: imageType, data, name: file.name })
        addAttachment({
          id: ref.id,
          name: file.name,
          kind: 'image',
          size: formatAttachmentBytes(ref.size),
          ref,
        })
        pushToast(`已添加图片 ${file.name}`, 'success')
      } catch (error) {
        pushToast(
          `图片上传失败：${error instanceof Error ? error.message : String(error)}`,
          'error',
        )
      }
    }
  }

  const submit = () => {
    if (running && session) {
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
    focusInput('start')
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape') {
      setMenu(null)
      return
    }
    if (menu === 'mention' && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      const length = mentionFiles.length
      if (length === 0) return
      setMenuIndex((current) => (current + (event.key === 'ArrowDown' ? 1 : -1) + length) % length)
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      if (running) return
      if (menu === 'mention') {
        const file = mentionFiles[menuIndex]
        if (file) quoteMention(file.path)
        else browseWorkspaceFiles()
        return
      }
      if (menu) {
        setMenu(null)
        return
      }
      submit()
    }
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
    focusInput('end')
  }

  return (
    <div className="composer-dock" data-waiting={waiting}>
      {controls?.attach === true && (
        <input
          ref={fileInputRef}
          type="file"
          multiple
          style={{ display: 'none' }}
          onChange={(event) => {
            void handleFiles(event.target.files)
            event.target.value = ''
          }}
        />
      )}

      <div className="composer-wrap">
        {controls?.plan === true && (session?.planning === true || (!session && draftPlan)) && (
          <div className="composer-alert" role="status" data-plan="true">
            <ListChecks size={13} />
            <span>计划：先计划，经批准后再执行（输入 /plan off 关闭）</span>
          </div>
        )}
        {controls?.approvals === true && waiting && (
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
          className={cn('composer', dragging && 'dragging')}
          onDragOver={(event) => {
            if (controls?.attach !== true) return
            event.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            if (controls?.attach !== true) return
            event.preventDefault()
            setDragging(false)
            void handleFiles(event.dataTransfer.files)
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
                  {attachment.kind === 'image' && attachment.ref !== undefined ? (
                    <AttachmentThumb attachment={attachment} className="context-thumb" />
                  ) : attachment.kind === 'image' ? (
                    <FileImage size={10} />
                  ) : (
                    <FileIcon size={10} />
                  )}
                  {attachment.name}
                  {attachment.size && <span className="context-size mono">{attachment.size}</span>}
                  <button type="button" onClick={() => removeAttachment(attachment.id)} aria-label="移除附件">
                    <X size={9} />
                  </button>
                </span>
              ))}
            </div>
          )}

          <div style={{ position: 'relative' }}>
            {showPlaceholder && (
              // 不再用 textarea 原生 placeholder：有输入法时浏览器会把插入点画到
              // placeholder 文本之后。覆盖层只负责画文字，点击穿透到 textarea。
              <div
                className="composer-placeholder"
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  inset: 0,
                  color: 'var(--text-3)',
                  pointerEvents: 'none',
                  whiteSpace: 'pre-wrap',
                  overflow: 'hidden',
                  userSelect: 'none',
                  opacity: waiting && !pendingQuestion ? 0.62 : 1,
                  ...inputTextStyle,
                }}
              >
                {placeholderText}
              </div>
            )}
            <textarea
              ref={textareaRef}
              className="composer-input"
              value={draft}
              rows={1}
              disabled={waiting && !pendingQuestion}
              aria-label="消息输入"
              aria-placeholder={placeholderText}
              aria-disabled={waiting && !pendingQuestion}
              onFocus={(event) => {
                // 焦点进入空框时把插入点与横向滚动都归零，避免沿用上一轮的偏移。
                if (event.currentTarget.value.length > 0) return
                event.currentTarget.setSelectionRange(0, 0)
                event.currentTarget.scrollLeft = 0
              }}
              onChange={(event) => {
                setDraft(event.target.value)
                if (controls?.mention === true && event.target.value.endsWith('@')
                  && !event.target.value.includes('@ ', event.target.value.length - 2)) {
                  setMenu('mention')
                }
              }}
              onCompositionStart={() => {
                composingRef.current = true
                setComposing(true)
              }}
              onCompositionEnd={() => {
                composingRef.current = false
                setComposing(false)
                measureHeight()
              }}
              onKeyDown={onKeyDown}
            />
          </div>

          <div className="composer-bar">
            <div className="composer-tools">
              {controls?.attach === true && <div className="menu-anchor">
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
                </Menu>
              </div>}

              {controls?.mention === true && <div className="menu-anchor">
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
                  {mentionFiles.length > 0 && (
                    <>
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
                    </>
                  )}
                  <MenuItem icon={<FolderOpen size={14} />} onClick={browseWorkspaceFiles}>
                    浏览全部文件
                  </MenuItem>
                  <div className="menu-foot">{mentionFiles.length === 0 ? '↵ 浏览文件 · esc 关闭' : '↑↓ 选择 · ↵ 打开 · esc 关闭'}</div>
                </Menu>
              </div>}

              </div>

            <div className="composer-run">
              {/* 模型 / 强度接的是会话级选择（`POST /api/session/model`）：切换
                  写进会话头，从下一次模型请求生效。 */}
              <div
                className="composer-config"
                style={{
                  alignItems: 'center',
                  gap: 1,
                  paddingRight: 5,
                  marginRight: 2,
                  borderRight: '1px solid var(--line-soft)',
                }}
              >
                {(hero || mode !== undefined) && (
                <div className="menu-anchor">
                  {hero ? (
                    <>
                      <button
                        type="button"
                        className="composer-pill"
                        disabled={waiting}
                        aria-label="选择新会话的模式"
                        aria-haspopup="menu"
                        aria-expanded={menu === 'mode'}
                        title="首条消息会按这个模式创建会话；默认模式在会话来建后确定"
                        onClick={() => setMenu(menu === 'mode' ? null : 'mode')}
                      >
                        <Workflow size={12} />
                        {draftMode === ''
                          ? <span>默认模式（建会话后确定）</span>
                          : <span>{draftMode}</span>}
                        <ChevronDown size={10} />
                      </button>
                      <Menu open={menu === 'mode'} onClose={() => setMenu(null)} align="right" up width={280}>
                        <div className="menu-label">模式</div>
                        <MenuItem
                          icon={<Workflow size={14} />}
                          hint="建会话后确定"
                          active={draftMode === ''}
                          onClick={() => {
                            setDraftMode('')
                            setMenu(null)
                          }}
                        >
                          默认模式
                        </MenuItem>
                        {modes.map((entry) => (
                          <MenuItem
                            key={entry.id}
                            icon={<Workflow size={14} />}
                            hint={entry.builtin ? '内置' : undefined}
                            active={draftMode === entry.id}
                            onClick={() => {
                              setDraftMode(entry.id)
                              setMenu(null)
                            }}
                          >
                            {entry.id}
                          </MenuItem>
                        ))}
                        {modes.length === 0 && (
                          <div className="menu-foot" role={modesError === undefined ? 'note' : 'alert'}>
                            {!modesLoaded
                              ? '正在读取模式列表…'
                              : modesError !== undefined
                                ? `模式列表读取失败：${modesError}`
                                : '服务端没有返回模式列表；仍可用服务端默认模式。'}
                          </div>
                        )}
                        {modesError !== undefined && (
                          <button
                            type="button"
                            className="menu-item"
                            onClick={() => void refreshModes()}
                          >
                            重新读取模式
                          </button>
                        )}
                      </Menu>
                    </>
                  ) : mode !== undefined ? (
                    // 模式在创建会话时确定，运行中没有切换路由：这里只展示，不放开关。
                    <span
                      className="composer-pill"
                      aria-label={`会话模式 ${mode}，在创建会话时确定，会话内不可切换`}
                      title={`模式在创建会话时确定，会话内不可切换：${mode}`}
                    >
                      <Workflow size={12} />
                      {mode}
                    </span>
                  ) : null}
                </div>
                )}

                <div className="menu-anchor">
                  <button
                    type="button"
                    className="composer-pill"
                    disabled={waiting}
                    title={hero ? '首条消息会按这个模型创建会话' : '模型（下次请求生效）'}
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
                    {models.length === 0 && (
                      <div className="menu-foot" role="note">暂无可用模型</div>
                    )}
                    {models.map((entry) => (
                      <button
                        type="button"
                        className={cn('menu-item model-item', entry.id === model?.id && 'selected')}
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
                            {entry.context === undefined ? 'ctx 未知' : `${compactNumber(entry.context)} ctx`}
                            {entry.priceIn === undefined || entry.priceOut === undefined
                              ? ''
                              : ` · $${entry.priceIn}/${entry.priceOut}`}
                          </span>
                        </span>
                        {entry.id === model?.id ? (
                          <Check size={13} className="menu-check" />
                        ) : !entry.enabled ? (
                          <span className="model-off">未启用</span>
                        ) : null}
                      </button>
                    ))}
                    {session && (
                      <div className="menu-foot" role="note">
                        切换后从下一次请求生效；正在执行的请求保持原样。
                      </div>
                    )}
                  </Menu>
                </div>

                <div className="menu-anchor">
                  <button
                    type="button"
                    className="composer-pill"
                    disabled={waiting}
                    title={hero ? '首条消息会按这个推理强度创建会话' : '推理强度（下次请求生效）'}
                    onClick={() => setMenu(menu === 'effort' ? null : 'effort')}
                  >
                    <Zap size={11} />
                    {effortOptions.find((option) => option.id === effort)?.label ?? '中'}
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
                        <span className="setting-dot" data-active={effort === option.id} />
                        <span className="setting-text">
                          <b>{option.label}</b>
                          <span>{option.desc}</span>
                        </span>
                        {effort === option.id && <Check size={13} className="menu-check" />}
                      </button>
                    ))}
                    {session && (
                      <div className="menu-foot" role="note">
                        切换后从下一次请求生效；正在执行的请求保持原样。
                      </div>
                    )}
                  </Menu>
                </div>

              </div>

              <button
                type="button"
                className={cn('send-btn', running && 'stop')}
                onClick={submit}
                disabled={!running && disabled}
                aria-label={running ? '停止运行' : '发送消息'}
              >
                {running ? <Square size={11} fill="currentColor" /> : <ArrowUp size={16} strokeWidth={2.2} />}
              </button>
            </div>
          </div>
        </div>

        {/* 快捷键与上下文占用已经在状态栏和 hero 提示里各有一处；输入块只保留
            「回到最新」这类和当前输入动作相关的入口。 */}
        {showJump && onJump && (
          <div className="composer-hints">
            <div className="composer-hints-left">
              <button type="button" className="hint-jump" onClick={onJump}>
                <ArrowDown size={11} /> 回到最新
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
