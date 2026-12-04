import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  FileText,
  GitBranch,
  Info,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
} from 'lucide-react'
import type { ChatItem, FileAttachmentRef, Source } from '@new-harness/client-ui-core/types'
import { clockTime } from '@new-harness/client-ui-core/format'
import { downloadAttachmentFile } from '@new-harness/client-ui-core/harness-runtime'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { Logo } from '@new-harness/client-ui-kit/Logo'
import { Modal } from '@new-harness/client-ui-kit/Modal'
import { Markdown } from './Markdown'
import { ToolCard } from './ToolCard'
import { PlanCard } from './PlanCard'
import { ApprovalCard } from './ApprovalCard'
import { QuestionCard } from './QuestionCard'
import { ArtifactCard } from './ArtifactCard'
import { AttachmentThumb } from './AttachmentImage'

type MessageOf<K extends ChatItem['kind']> = Extract<ChatItem, { kind: K }>

/** 长用户消息折叠的行数；与 .user-text[data-collapsed] 的 max-height 保持一致。 */
const USER_MESSAGE_LINES = 6

function CitationList({ citations }: { citations: Source[] }) {
  return (
    <div className="citations">
      {citations.map((source, index) => (
        <a
          key={source.url}
          className="citation"
          href={source.url}
          target="_blank"
          rel="noreferrer noopener"
          title={source.title}
        >
          <span className="citation-index">{index + 1}</span>
          <span className="citation-domain">{source.domain}</span>
        </a>
      ))}
    </div>
  )
}

function MessageActions({
  item,
  role,
}: {
  item: MessageOf<'user'> | MessageOf<'assistant'>
  role: 'user' | 'assistant'
}) {
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const forkAtMessage = useUIStore((state) => state.forkAtMessage)
  const pushToast = useUIStore((state) => state.pushToast)
  const [copied, setCopied] = useState(false)
  const [vote, setVote] = useState<'up' | 'down' | null>(null)
  const [forkOpen, setForkOpen] = useState(false)
  const [prompt, setPrompt] = useState('')
  const copyTimer = useRef<number | undefined>(undefined)

  useEffect(() => () => window.clearTimeout(copyTimer.current), [])

  const copyMessage = async () => {
    try {
      await navigator.clipboard.writeText(item.text)
      setCopied(true)
      window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => setCopied(false), 1400)
    } catch {
      pushToast('复制失败，请手动选择文本', 'warning')
    }
  }

  const closeFork = () => {
    setForkOpen(false)
    setPrompt('')
  }

  const submitFork = () => {
    const instruction = prompt.trim()
    if (!instruction) return
    if (!activeSessionId) {
      pushToast('当前没有打开的会话，无法分支', 'warning')
      return
    }
    forkAtMessage(activeSessionId, item.id, instruction)
    closeFork()
  }

  return (
    <>
      <div className="message-actions" data-role={role}>
        <button
          type="button"
          className="msg-action"
          data-copied={copied || undefined}
          onClick={() => void copyMessage()}
          title={copied ? '已复制' : '复制'}
          aria-label={copied ? '已复制' : '复制消息'}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
        </button>
        <button
          type="button"
          className="msg-action"
          data-vote={vote === 'up' ? 'up' : undefined}
          onClick={() => setVote((value) => (value === 'up' ? null : 'up'))}
          aria-pressed={vote === 'up'}
          title="有帮助"
          aria-label="有帮助"
        >
          <ThumbsUp size={12} />
        </button>
        <button
          type="button"
          className="msg-action"
          data-vote={vote === 'down' ? 'down' : undefined}
          onClick={() => setVote((value) => (value === 'down' ? null : 'down'))}
          aria-pressed={vote === 'down'}
          title="没帮助"
          aria-label="没帮助"
        >
          <ThumbsDown size={12} />
        </button>
        <button
          type="button"
          className="msg-action msg-action-labeled"
          onClick={() => setForkOpen(true)}
          title="在新对话中分支"
          aria-label="在新对话中分支"
        >
          <GitBranch size={12} />
          <span>分支</span>
        </button>
        <span className="message-meta">{clockTime(item.ts)}</span>
      </div>
      <Modal
        open={forkOpen}
        onClose={closeFork}
        title="在新对话中分支"
        description={
          role === 'user'
            ? '从这条提问之后分叉，原会话保持不变。'
            : '从这条回复之后分叉，原会话保持不变。'
        }
      >
        <div className="form-field">
          <label htmlFor={`fork-prompt-${item.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`}>分支指令</label>
          <input
            id={`fork-prompt-${item.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`}
            value={prompt}
            autoFocus
            maxLength={2000}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                submitFork()
              }
            }}
            placeholder="例如：沿这条线索继续排查"
          />
        </div>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={closeFork}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={submitFork}
            disabled={!prompt.trim()}
          >
            创建分支
          </button>
        </div>
      </Modal>
    </>
  )
}

function UserMessage({ item }: { item: MessageOf<'user'> }) {
  const [expanded, setExpanded] = useState(false)
  const [overflowing, setOverflowing] = useState(false)
  const textRef = useRef<HTMLParagraphElement>(null)
  const pushToast = useUIStore((state) => state.pushToast)
  // 已上传图片渲染成缩略图，已上传文件渲染成可下载的文件 chip；其余附件
  // （本地文件、没有引用）仍用文本标签。
  const images = item.attachments?.filter((attachment) => attachment.kind === 'image' && attachment.ref !== undefined) ?? []
  const files = item.attachments?.filter((attachment) => attachment.kind === 'file' && attachment.fileRef !== undefined) ?? []
  const chips = item.attachments?.filter(
    (attachment) =>
      !(attachment.kind === 'image' && attachment.ref !== undefined)
      && !(attachment.kind === 'file' && attachment.fileRef !== undefined),
  ) ?? []

  const downloadFile = (fileRef: FileAttachmentRef): void => {
    void downloadAttachmentFile(fileRef).catch((error: unknown) => {
      pushToast(`文件下载失败：${error instanceof Error ? error.message : String(error)}`, 'error')
    })
  }

  useLayoutEffect(() => {
    const element = textRef.current
    if (!element) return
    const lineHeight = Number.parseFloat(window.getComputedStyle(element).lineHeight)
    const limit = (Number.isFinite(lineHeight) ? lineHeight : 21.6) * USER_MESSAGE_LINES
    setOverflowing(element.scrollHeight > limit + 1)
  }, [item.text])

  const collapsed = overflowing && !expanded

  return (
    <article className="message message-user">
      <div className="user-stack">
        <div className="user-bubble">
          {(chips.length > 0 || item.mentions?.length || files.length > 0) && (
            <div className="user-context">
              {item.mentions?.map((mention) => (
                <span className="user-context-chip mono" key={mention.id}>
                  @{mention.label}
                </span>
              ))}
              {files.map((attachment) => {
                const fileRef = attachment.fileRef
                if (fileRef === undefined) return null
                return (
                  <button
                    type="button"
                    className="user-context-chip user-file-chip mono"
                    key={attachment.id}
                    onClick={() => downloadFile(fileRef)}
                    title={`下载 ${attachment.name}`}
                  >
                    <FileText size={10} />
                    <span className="user-file-name">{attachment.name}</span>
                    {attachment.size && <span className="user-file-size">{attachment.size}</span>}
                  </button>
                )
              })}
              {chips.map((attachment) => (
                <span className="user-context-chip mono" key={attachment.id}>
                  {attachment.name}
                </span>
              ))}
            </div>
          )}
          {images.length > 0 && (
            <div className="user-images">
              {images.map((attachment) => (
                <AttachmentThumb
                  key={attachment.id}
                  attachment={attachment}
                  className="user-image"
                  zoomable
                />
              ))}
            </div>
          )}
          <p className="user-text" ref={textRef} data-collapsed={collapsed ? 'true' : undefined}>
            {item.text}
          </p>
          {overflowing && (
            <button
              type="button"
              className="message-more"
              onClick={() => setExpanded((value) => !value)}
              aria-expanded={expanded}
            >
              {expanded ? '收起' : '显示更多'}
            </button>
          )}
        </div>
        <MessageActions item={item} role="user" />
      </div>
    </article>
  )
}

function AssistantMessage({ item }: { item: MessageOf<'assistant'> }) {
  const models = useUIStore((state) => state.models)
  const model = models.find((entry) => entry.id === item.model)
  // 模型回复里的图片与用户图片用同一套缩略图/灯箱；没有图片时 DOM 不变。
  const images = item.attachments?.filter(
    (attachment) => attachment.kind === 'image' && attachment.ref !== undefined,
  ) ?? []

  return (
    <article className="message message-assistant">
      <div className="assistant-avatar">
        <Logo size={22} />
      </div>
      <div className="assistant-content">
        <div className="assistant-head">
          <span className="assistant-name">Harness</span>
          {model && <span className="assistant-model mono">{model.name}</span>}
          {item.phase !== undefined && (
            <span
              className="chip mono"
              style={{ height: 16, padding: '0 5px', fontSize: 9.5 }}
              title={item.phase.node === undefined ? `阶段 ${item.phase.kind}` : `阶段 ${item.phase.kind} · 节点 ${item.phase.node}`}
            >
              {item.phase.node === undefined ? item.phase.kind : `${item.phase.kind}:${item.phase.node}`}
            </span>
          )}
          {item.streaming && <span className="streaming-dot" title="正在生成" />}
        </div>
        {images.length > 0 && (
          <div className="assistant-images">
            {images.map((attachment) => (
              <AttachmentThumb
                key={attachment.id}
                attachment={attachment}
                className="assistant-image"
                zoomable
              />
            ))}
          </div>
        )}
        <div className="assistant-body">
          <Markdown source={item.text} />
          {item.streaming && <span className="stream-caret" />}
          {item.citations && item.citations.length > 0 && !item.streaming && (
            <CitationList citations={item.citations} />
          )}
        </div>
        {!item.streaming && <MessageActions item={item} role="assistant" />}
      </div>
    </article>
  )
}

function Reasoning({ item }: { item: Extract<ChatItem, { kind: 'reasoning' }> }) {
  // Reasoning arrives as growing text; a finished block has a duration. While
  // it streams the body stays open unless the reader collapses it, then the
  // block closes to its summary line once the thought completes.
  const live = !item.stopped && item.durationSec == null && item.streaming !== false
  const [manual, setManual] = useState<boolean | null>(null)
  const open = manual ?? live
  const preview = item.text.replace(/\s+/g, ' ').trim()
  const label = item.stopped
    ? '思考已停止'
    : live
      ? '思考中'
      : item.durationSec == null
        ? '思考已结束'
        : `思考了 ${item.durationSec} 秒`

  return (
    <div className="reasoning" data-open={open} data-live={live}>
      <button
        type="button"
        className="reasoning-head"
        onClick={() => setManual((value) => !(value ?? live))}
        aria-expanded={open}
      >
        <Sparkles size={13} />
        <span className="reasoning-state">
          {label}
          {live && (
            <span className="reasoning-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          )}
        </span>
        {!open && preview && (
          <>
            <span className="reasoning-sep" aria-hidden="true">
              ·
            </span>
            <span className="reasoning-preview">
              {preview.slice(0, 46)}
              {preview.length > 46 ? '…' : ''}
            </span>
          </>
        )}
        <ChevronRight size={12} className={open ? 'tool-chev open' : 'tool-chev'} />
      </button>
      {open && <div className="reasoning-body">{item.text}</div>}
    </div>
  )
}

export function MessageItem({
  item,
  sessionStatus,
}: {
  item: ChatItem
  sessionStatus: string
}) {
  if (item.kind === 'user') {
    return <UserMessage item={item} />
  }

  if (item.kind === 'reasoning') {
    return (
      <article className="message message-assistant message-gutter reasoning-wrap">
        <Reasoning item={item} />
      </article>
    )
  }

  if (item.kind === 'tool') {
    return (
      <article className="message message-assistant message-gutter tool-wrap" data-kind={item.tool.kind}>
        <span className="tool-rail" aria-hidden="true" />
        <div className="assistant-content">
          <ToolCard tool={item.tool} />
        </div>
      </article>
    )
  }

  if (item.kind === 'plan') {
    return (
      <article className="message message-assistant message-gutter message-card">
        <div className="assistant-content">
          <PlanCard plan={item.plan} live={sessionStatus === 'running'} />
        </div>
      </article>
    )
  }

  if (item.kind === 'approval') {
    return (
      <article className="message message-assistant message-gutter message-card">
        <div className="assistant-content">
          <ApprovalCard approval={item.approval} />
        </div>
      </article>
    )
  }

  if (item.kind === 'question') {
    return (
      <article className="message message-assistant message-gutter message-card">
        <div className="assistant-content">
          <QuestionCard question={item.question} />
        </div>
      </article>
    )
  }

  if (item.kind === 'notice') {
    const Icon =
      item.tone === 'success'
        ? CheckCircle2
        : item.tone === 'warning' || item.tone === 'error'
          ? AlertTriangle
          : Info
    return (
      <article className="message message-assistant message-gutter notice-wrap">
        <div className="assistant-content">
          <div className="notice" data-tone={item.tone}>
            <Icon size={13} />
            <span>{item.text}</span>
          </div>
        </div>
      </article>
    )
  }

  if (item.kind === 'artifact') {
    return (
      <article className="message message-assistant message-gutter message-card">
        <div className="assistant-content">
          <ArtifactCard item={item} />
        </div>
      </article>
    )
  }

  return <AssistantMessage item={item} />
}
