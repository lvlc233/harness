import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ClipboardEvent, DragEvent, KeyboardEvent } from 'react'
import { formatAttachmentBytes } from '@new-harness/client-ui-core/attachments'
import {
  listHarnessCommands,
  queueHarnessMessage,
  steerHarnessMessage,
  uploadFileAttachment,
  uploadImageAttachment,
  type HarnessSlashCommand,
} from '@new-harness/client-ui-core/harness-runtime'
import { modKey } from '@new-harness/client-ui-core/platform'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { filterCommands, useStudioCommands } from '../runtime/commands'
import { Icon } from '../ui/icons'
import { ImageThumb } from './AttachmentView'
import { ClearConfirmRow } from './ClearConfirmRow'
import { ModelPicker } from './ModelPicker'
import { ServiceNotice } from './ServiceNotice'
import { SlashMenu, type SlashMenuItem } from './SlashMenu'
import { useQueue } from './useQueue'

/** 一张正在上传的附件（还没有拿到服务端引用）。 */
interface Uploading {
  readonly id: string
  readonly name: string
  readonly kind: 'image' | 'file'
}

/** `/` 菜单的一行：展示信息，加选中之后做什么。 */
interface SlashRow {
  /** 交给菜单渲染的那一行。 */
  readonly item: SlashMenuItem
  /** 选中后执行。 */
  readonly apply: () => void
}

/** 输入区属性。 */
export interface ComposerProps {
  /** 摆放位置：空态居中用 `hero`，会话底部用 `docked`。 */
  readonly variant?: 'hero' | 'docked'
  /** 发出消息后的回调（会话用它把时间线贴回底部）。 */
  readonly onSend?: () => void
}

/** 输入框的唯一提示：不按模式改写，也不承诺“比这更具体的”意思。 */
const PLACEHOLDER = '有什么想做的？'

/**
 * 把文件读成标准 base64（不带 `data:` 前缀）；附件接口只收这个形状。
 * @param file - 浏览器选中的文件。
 * @returns base64 文本。
 */
function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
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
}

/**
 * 取图片文件的 MIME；只认附件服务白名单里的四种光栅图。
 * @param file - 浏览器选中的文件。
 * @returns 后端认识的图片 MIME；不是图片时为空串。
 */
function imageMediaTypeOf(file: File): string {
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
 * 取非图片文件的 MIME；浏览器没给 `type` 时退回二进制流。
 * @param file - 浏览器选中的文件。
 * @returns 交给附件接口的 mediaType。
 */
function fileMediaTypeOf(file: File): string {
  const mediaType = file.type.trim().toLowerCase()
  if (/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mediaType)) return mediaType
  return 'application/octet-stream'
}

/**
 * 对话输入区：一句话直接发出去，运行中排队/注入，附件与停止都在这里。
 *
 * 草稿与会话态使用同一份模型和附件入口；右端是发送或停止。附件上传尚未完成时，
 * 发送等待收到引用，避免材料遗漏。计划是模式，不是输入区开关。
 *
 * 发送只有一次 `POST /api/chat`：判定与换做法都在宿主那边、在开答之前完成，
 * 界面不预判方式、不重建会话、不设门禁。运行中 Enter 排队、⌘↵ 注入。能力动作
 * 不在输入区判定：模型在回复里写 `<action>` 块，宿主在轮内执行并留痕。
 * @param props - 摆放位置与发送后回调。
 * @returns 输入区。
 */
export function Composer({ variant = 'docked', onSend }: ComposerProps) {
  const docked = variant === 'docked'

  const connected = useUIStore((state) => state.service.status === 'connected')
  const draft = useUIStore((state) => state.composerDraft)
  const attachments = useUIStore((state) => state.composerAttachments)
  const mentions = useUIStore((state) => state.composerMentions)
  const removeMention = useUIStore((state) => state.removeMention)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const hasSession = useUIStore((state) => state.sessions.some((entry) => entry.id === state.activeSessionId))
  const status = useUIStore(
    (state) => state.sessions.find((entry) => entry.id === state.activeSessionId)?.status,
  )
  const awaitingApproval = useUIStore((state) => {
    const session = state.sessions.find((entry) => entry.id === state.activeSessionId)
    if (session === undefined || session.status !== 'waiting') return false
    return !session.messages.some(
      (item) => item.kind === 'question' && item.question.status === 'pending',
    )
  })
  const setComposerDraft = useUIStore((state) => state.setComposerDraft)
  const addAttachment = useUIStore((state) => state.addAttachment)
  const removeAttachment = useUIStore((state) => state.removeAttachment)
  const sendMessage = useUIStore((state) => state.sendMessage)
  const stopRun = useUIStore((state) => state.stopRun)
  const pushToast = useUIStore((state) => state.pushToast)

  const queue = useQueue(
    docked && hasSession ? activeSessionId : undefined,
    status === 'running' || status === 'waiting',
  )

  const [uploads, setUploads] = useState<readonly Uploading[]>([])
  const [runningAction, setRunningAction] = useState<'queue' | 'steer'>()
  const runningActionRef = useRef(false)
  const [dragging, setDragging] = useState(false)
  const [composing, setComposing] = useState(false)
  const [modeNotice, setModeNotice] = useState<{ title: string; detail?: string }>()
  const [clearPending, setClearPending] = useState(false)
  // `/` 菜单：模板命令来自宿主，界面动作来自命令清单；两者在同一个列表里选。
  const [slashTemplates, setSlashTemplates] = useState<readonly HarnessSlashCommand[]>()
  const [slashTemplatesError, setSlashTemplatesError] = useState<string>()
  const [slashActive, setSlashActive] = useState(0)
  const [slashDismissed, setSlashDismissed] = useState<string>()

  const commands = useStudioCommands()
  const composingRef = useRef(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const composerRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  /** 待落的光标位置：模板命令插进草稿后要把插入点放到末尾。 */
  const caretRef = useRef<number | undefined>(undefined)

  // 清空全部会话是人的入口：命令中心发起，输入区出确认条；确认前不删任何东西。
  useEffect(() => {
    const onRequestClear = () => setClearPending(true)
    window.addEventListener('studio:clear-sessions', onRequestClear)
    return () => window.removeEventListener('studio:clear-sessions', onRequestClear)
  }, [])

  const running = status === 'running'
  const waiting = status === 'waiting'
  // 附件入口不随方式出现或消失：能不能把材料递进来是人这一侧的事，谁去读它是
  // 判定与方式的事。运行中只能排队文本，所以那时按钮禁用并写明原因。
  const canAttach = connected && !running && !waiting
  const canSend = draft.trim() !== '' || attachments.length > 0 || mentions.length > 0

  // `/` 只在开头触发，且只在还没写完命令名时：`价格/成本` 这类中间斜杠不是命令，
  // 空格之后是在写参数，菜单让位给正文。
  const slashToken = /^\/(\S*)$/.exec(draft)
  const slashQuery = slashToken?.[1] ?? ''
  const slashOpen = slashToken !== null && draft !== slashDismissed

  // 模板命令由宿主给：`<home>/commands/*.md` 随时可能变，打开菜单时读一次。
  useEffect(() => {
    if (!slashOpen || slashTemplates !== undefined) return
    const controller = new AbortController()
    void listHarnessCommands(controller.signal).then(
      (list) => {
        setSlashTemplates(list)
        setSlashTemplatesError(undefined)
      },
      (failure: unknown) => {
        if (controller.signal.aborted) return
        setSlashTemplatesError(failure instanceof Error ? failure.message : String(failure))
      },
    )
    return () => controller.abort()
  }, [slashOpen, slashTemplates])

  useEffect(() => {
    setSlashActive(0)
  }, [slashQuery, slashOpen])

  // 模板命令插进草稿后把插入点放到末尾，用户接着写参数。
  useEffect(() => {
    const caret = caretRef.current
    if (caret === undefined) return
    caretRef.current = undefined
    const element = textareaRef.current
    if (element === null) return
    element.focus({ preventScroll: true })
    element.setSelectionRange(caret, caret)
  }, [draft])

  const dismissSlash = useCallback(() => {
    setSlashDismissed(draft)
  }, [draft])

  const slashRows = useMemo<readonly SlashRow[]>(() => {
    if (!slashOpen) return []
    const needle = slashQuery.toLowerCase()
    const rows: SlashRow[] = []
    for (const command of slashTemplates ?? []) {
      if (needle !== '' && !command.name.toLowerCase().includes(needle)) continue
      rows.push({
        item: {
          key: `template:${command.name}`,
          group: '命令',
          label: `/${command.name}`,
          ...(command.description === undefined ? {} : { hint: command.description }),
          icon: 'terminal',
        },
        apply: () => {
          const next = `/${command.name} `
          caretRef.current = next.length
          setComposerDraft(next)
        },
      })
    }
    for (const command of filterCommands(commands, slashQuery)) {
      rows.push({
        item: {
          key: command.key,
          group: command.group,
          label: command.label,
          ...(command.hint === undefined ? {} : { hint: command.hint }),
          icon: command.icon,
        },
        apply: () => {
          dismissSlash()
          command.run()
          // 命令不是消息：执行完草稿里不留下那个 `/`。
          setComposerDraft('')
          if (command.opensSurface !== true) textareaRef.current?.focus({ preventScroll: true })
        },
      })
    }
    return rows
  }, [slashOpen, slashQuery, slashTemplates, commands, setComposerDraft, dismissSlash])

  const activeRow = Math.min(slashActive, Math.max(0, slashRows.length - 1))

  const pickSlash = useCallback((index: number) => {
    slashRows[index]?.apply()
  }, [slashRows])

  const measure = useCallback(() => {
    const element = textareaRef.current
    if (element === null) return
    if (element.value === '') {
      element.style.height = ''
      return
    }
    const { scrollTop, selectionStart, value } = element
    const atEnd = document.activeElement === element && selectionStart === value.length
    element.style.height = '0px'
    element.style.height = `${Math.min(216, Math.max(52, element.scrollHeight))}px`
    // 光标在末尾时贴到底部，避免插入点跑到可见区域外。
    element.scrollTop = atEnd ? element.scrollHeight : scrollTop
  }, [])

  // 输入法组合期间不量高：强制重排会把组合串与候选框一起抖一下。
  useEffect(() => {
    if (composingRef.current) return
    measure()
  }, [draft, measure])

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      textareaRef.current?.focus({ preventScroll: true })
      measure()
    })
    return () => cancelAnimationFrame(frame)
  }, [measure])

  useEffect(() => {
    const onFocus = () => {
      const element = textareaRef.current
      if (element === null) return
      element.focus({ preventScroll: true })
      const at = element.value.length
      element.setSelectionRange(at, at)
    }
    window.addEventListener('studio:focus-composer', onFocus)
    return () => window.removeEventListener('studio:focus-composer', onFocus)
  }, [])

  const handleFiles = useCallback(async (files: readonly File[]) => {
    const pending = files.map((file) => {
      const imageType = imageMediaTypeOf(file)
      const entry: Uploading = {
        id: `up-${Math.random().toString(36).slice(2, 9)}`,
        name: file.name,
        kind: imageType === '' ? 'file' : 'image',
      }
      return { file, imageType, entry }
    })
    setUploads((current) => [...current, ...pending.map(({ entry }) => entry)])
    for (const { file, imageType, entry } of pending) {
      try {
        const data = await readBase64(file)
        if (imageType !== '') {
          const ref = await uploadImageAttachment({ mediaType: imageType, data, name: file.name })
          addAttachment({
            id: ref.id,
            name: file.name,
            kind: 'image',
            size: formatAttachmentBytes(ref.size),
            ref,
          })
        } else {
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
        }
      } catch (failure) {
        pushToast(
          `上传 ${file.name} 失败：${failure instanceof Error ? failure.message : String(failure)}`,
          'error',
        )
      } finally {
        setUploads((current) => current.filter((item) => item.id !== entry.id))
      }
    }
  }, [addAttachment, pushToast])

  const sendDuringRun = useCallback((action: 'queue' | 'steer') => {
    const text = draft.trim()
    if (text === '' || runningActionRef.current) return
    runningActionRef.current = true
    setRunningAction(action)
    const hadAttachments = attachments.length > 0 || mentions.length > 0
    const mutate = action === 'queue' ? queueHarnessMessage : steerHarnessMessage
    void mutate(activeSessionId, text).then(
      () => {
        // 请求期间可以继续写或切会话，不删除后来写入的草稿。
        const current = useUIStore.getState()
        if (current.activeSessionId === activeSessionId && current.composerDraft === draft) {
          setComposerDraft('')
        }
        pushToast(action === 'queue' ? '已排到下一轮' : '已注入当前轮，下一步请求会看到它', 'success')
        if (hadAttachments) pushToast('只发送文本，附件留在输入框', 'info')
        if (action === 'queue') void queue.refresh()
      },
      (failure: unknown) => {
        pushToast(`${action === 'queue' ? '排队' : '调整当前轮'}失败：${failure instanceof Error ? failure.message : String(failure)}`, 'error')
      },
    ).finally(() => {
      runningActionRef.current = false
      setRunningAction(undefined)
    })
  }, [draft, attachments.length, mentions.length, activeSessionId, setComposerDraft, pushToast, queue])

  const queueCurrent = useCallback(() => sendDuringRun('queue'), [sendDuringRun])
  const steerCurrent = useCallback(() => sendDuringRun('steer'), [sendDuringRun])

  /**
   * 送出一条消息。
   *
   * 判定不在发送路径上：消息照这里的顺序落地，宿主在开答前自己判一次，
   * 判成要换就换、判不成照当前方式开工。前端不做判定、不做重建、不设门禁。
   */
  const sendDraft = useCallback(() => {
    const text = draft.trim()
    if (text === '') return
    useUIStore.getState().sendMessage(text)
    onSend?.()
  }, [draft, onSend])

  const submit = useCallback(() => {
    if (awaitingApproval || uploads.length > 0) return
    if (running) {
      queueCurrent()
      return
    }
    if (waiting) {
      sendMessage()
      return
    }
    if (draft.trim() === '') {
      // 只有附件：没有文字可送，附件照原样发出去。
      if (attachments.length > 0 || mentions.length > 0) {
        sendMessage()
        onSend?.()
      }
      return
    }
    void sendDraft()
  }, [awaitingApproval, uploads.length, running, waiting, draft, attachments.length, mentions.length, queueCurrent, sendMessage, onSend, sendDraft])

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // 输入法正在组合时按键属于候选词，既不是发送也不是菜单导航。
    if (event.nativeEvent.isComposing) return
    if (slashOpen) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const delta = event.key === 'ArrowDown' ? 1 : -1
        setSlashActive((index) => Math.min(Math.max(index + delta, 0), Math.max(0, slashRows.length - 1)))
        return
      }
      if (event.key === 'Escape') {
        // 只关菜单：不冒泡给浮层与全局 Esc。
        event.preventDefault()
        event.stopPropagation()
        dismissSlash()
        return
      }
      const plain = !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
      if ((event.key === 'Enter' || event.key === 'Tab') && plain && slashRows.length > 0) {
        event.preventDefault()
        pickSlash(activeRow)
        return
      }
      // 没有候选时 Enter 照旧发送原文：菜单只是视图，不改写消息。
    }
    if (event.key !== 'Enter') return
    const mod = event.metaKey || event.ctrlKey
    if (!mod && event.shiftKey) return
    event.preventDefault()
    if (running) {
      if (mod) steerCurrent()
      else queueCurrent()
      return
    }
    submit()
  }

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!canAttach) return
    const files: File[] = []
    for (let index = 0; index < event.clipboardData.items.length; index += 1) {
      const item = event.clipboardData.items[index]
      if (item.kind !== 'file') continue
      const file = item.getAsFile()
      if (file !== null) files.push(file)
    }
    if (files.length === 0) return
    event.preventDefault()
    void handleFiles(files)
  }

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!canAttach) return
    event.preventDefault()
    setDragging(true)
  }

  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
    setDragging(false)
  }

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!canAttach) return
    event.preventDefault()
    setDragging(false)
    const files = Array.from(event.dataTransfer.files)
    if (files.length > 0) void handleFiles(files)
  }

  const sendHint = awaitingApproval
    ? '先在对话里处理待批准的请求，或停止本轮…'
    : running
      ? `运行中：Enter 排队，${modKey('↵')} 注入当前轮`
      : PLACEHOLDER
  const showPlaceholder = draft.length === 0 && !composing

  return (
    <div className="composer-shell" data-variant={variant}>
      {docked ? <ServiceNotice variant="strip" /> : null}

      {clearPending ? (
        <ClearConfirmRow
          onKeep={() => {
            setClearPending(false)
            textareaRef.current?.focus({ preventScroll: true })
          }}
        />
      ) : null}

      {modeNotice === undefined ? null : (
        <div className="capability-notice" data-tone="trial" role="status">
          <Icon name="bolt" size={14} />
          <div className="capability-notice-body">
            <span className="capability-notice-title">{modeNotice.title}</span>
            {modeNotice.detail === undefined ? null : (
              <span className="capability-notice-detail">{modeNotice.detail}</span>
            )}
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={() => setModeNotice(undefined)}
            aria-label="收起"
          >
            <Icon name="close" size={13} />
          </button>
        </div>
      )}

      {docked && (queue.entries.length > 0 || queue.error !== undefined) ? (
        <div className="queue" aria-label="排队中的消息">
          {queue.entries.length > 0 ? (
            <>
              <div className="queue-head">
                <Icon name="clock" size={12} />
                <span>{queue.entries.length} 条消息排队中</span>
                <span className="queue-hint">当前轮结束后按顺序执行；不重新判定方式</span>
              </div>
              <ol className="queue-list">
                {queue.entries.map((entry) => (
                  <li className="queue-item" key={entry.id}>
                    <span className="queue-text">{entry.content}</span>
                    <button
                      type="button"
                      className="chip-remove"
                      onClick={() => void queue.remove(entry.id)}
                      aria-label="移除这条排队消息"
                      title="移除"
                    >
                      <Icon name="close" size={11} />
                    </button>
                  </li>
                ))}
              </ol>
            </>
          ) : null}
          {queue.error === undefined ? null : (
            <div className="queue-error">
              <span>读取排队列表失败：{queue.error}</span>
              <button type="button" className="menu-link" onClick={() => void queue.refresh()}>
                重试
              </button>
            </div>
          )}
        </div>
      ) : null}

      <div
        className="composer"
        ref={composerRef}
        data-variant={variant}
        data-dragging={dragging ? 'true' : undefined}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="composer-file-input"
          onChange={(event) => {
            const files = Array.from(event.target.files ?? [])
            event.target.value = ''
            void handleFiles(files)
          }}
        />

        {attachments.length > 0 || mentions.length > 0 || uploads.length > 0 ? (
          <div className="composer-attachments">
            {attachments.map((attachment) => (
              <span className="composer-attachment" key={attachment.id}>
                {attachment.kind === 'image' && attachment.ref !== undefined ? (
                  <ImageThumb
                    attachment={attachment}
                    imageRef={attachment.ref}
                    className="composer-thumb"
                  />
                ) : (
                  <Icon name="file" size={13} />
                )}
                <span className="composer-attachment-name">{attachment.name}</span>
                {attachment.size === undefined ? null : (
                  <span className="composer-attachment-size mono">{attachment.size}</span>
                )}
                <button
                  type="button"
                  className="chip-remove"
                  onClick={() => removeAttachment(attachment.id)}
                  aria-label={`移除 ${attachment.name}`}
                  title="移除"
                >
                  <Icon name="close" size={11} />
                </button>
              </span>
            ))}
            {mentions.map((mention) => (
              <span className="composer-attachment" key={mention.id} title={mention.path}>
                <Icon name="file" size={13} />
                <span className="composer-attachment-name">{mention.label}</span>
                <span className="composer-attachment-size">引用路径</span>
                <button type="button" className="chip-remove" onClick={() => removeMention(mention.id)} aria-label={`移除引用 ${mention.label}`}>
                  <Icon name="close" size={11} />
                </button>
              </span>
            ))}
            {uploads.map((upload) => (
              <span className="composer-attachment is-uploading" key={upload.id}>
                <Icon name={upload.kind === 'image' ? 'image' : 'file'} size={13} />
                <span className="composer-attachment-name">{upload.name}</span>
                <span className="composer-attachment-size">上传中…</span>
              </span>
            ))}
          </div>
        ) : null}

        <div className="composer-field">
          <textarea
            ref={textareaRef}
            className="composer-input"
            value={draft}
            rows={1}
            aria-label="消息"
            aria-placeholder={sendHint}
            spellCheck={false}
            disabled={awaitingApproval}
            onChange={(event) => setComposerDraft(event.target.value)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onCompositionStart={() => {
              composingRef.current = true
              setComposing(true)
            }}
            onCompositionEnd={() => {
              composingRef.current = false
              setComposing(false)
              measure()
            }}
          />
          {showPlaceholder ? (
            <div className="composer-placeholder" key={sendHint} aria-hidden="true">
              {sendHint}
            </div>
          ) : null}
        </div>

        <div className="composer-bar">
          <div className="composer-tools">
            <ModelPicker variant={docked ? 'composer' : 'hero'} />
            <button
              type="button"
              className={docked ? 'icon-button quiet' : 'composer-attach-entry'}
              aria-label="添加附件"
              title={canAttach
                ? '添加图片或文件（也可粘贴、拖入）'
                : connected ? '运行中只能发送文本' : '宿主尚未连接'}
              disabled={!canAttach}
              onClick={() => fileInputRef.current?.click()}
            >
              <Icon name="paperclip" size={16} />
              {docked ? null : <span>添加材料</span>}
            </button>
          </div>
          <div className="composer-actions">
            {docked ? null : <span className="composer-enter-hint">Enter 发送</span>}
            {running ? (
              <>
                <button type="button" className="composer-attach-entry" onClick={queueCurrent} disabled={draft.trim() === '' || runningAction !== undefined} title="Enter：当前轮结束后执行">
                  {runningAction === 'queue' ? '排队中…' : '下一轮'}
                </button>
                <button type="button" className="composer-attach-entry" onClick={steerCurrent} disabled={draft.trim() === '' || runningAction !== undefined} title={`${modKey('↵')}：立即调整当前轮`}>
                  {runningAction === 'steer' ? '调整中…' : '现在调整'}
                </button>
              </>
            ) : null}
            {running || waiting ? (
              <button
                type="button"
                className="send-button is-stop"
                aria-label="停止运行"
                title="停止运行"
                onClick={() => stopRun()}
              >
                <Icon name="stop" size={14} />
              </button>
            ) : (
              <button
                type="button"
                className="send-button"
                aria-label="发送消息"
                title="发送（Enter）"
                disabled={!canSend || awaitingApproval || uploads.length > 0}
                onClick={submit}
              >
                <Icon name="send" size={15} />
              </button>
            )}
          </div>
        </div>

        {dragging ? (
          <div className="composer-drop" aria-hidden="true">
            <Icon name="paperclip" size={15} />
            <span>松开以添加附件</span>
          </div>
        ) : null}
      </div>

      {slashOpen ? (
        <SlashMenu
          anchor={composerRef.current}
          items={slashRows.map((row) => row.item)}
          active={activeRow}
          onHover={setSlashActive}
          onPick={pickSlash}
          note={slashTemplatesError === undefined
            ? undefined
            : `命令清单读不到：${slashTemplatesError}`}
        />
      ) : null}
    </div>
  )
}
