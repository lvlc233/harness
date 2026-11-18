import { useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Info,
  Sparkles,
} from 'lucide-react'
import type { ChatItem, Source } from '../../types'
import { clockTime } from '../../lib/format'
import { useUIStore } from '../../lib/store'
import { Logo } from '../ui/Logo'
import { Markdown } from './Markdown'
import { ToolCard } from './ToolCard'
import { PlanCard } from './PlanCard'
import { ApprovalCard } from './ApprovalCard'
import { QuestionCard } from './QuestionCard'
import { ArtifactCard } from './ArtifactCard'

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
  const models = useUIStore((state) => state.models)
  const openFile = useUIStore((state) => state.openFile)

  if (item.kind === 'user') {
    return (
      <article className="message message-user">
        <div className="user-bubble">
          {(item.attachments?.length || item.mentions?.length) && (
            <div className="user-context">
              {item.mentions?.map((mention) => (
                <span className="user-context-chip mono" key={mention.id}>
                  @{mention.label}
                </span>
              ))}
              {item.attachments?.map((attachment) => (
                <span className="user-context-chip mono" key={attachment.id}>
                  {attachment.name}
                </span>
              ))}
            </div>
          )}
          <p>{item.text}</p>
        </div>
        <span className="message-time">{clockTime(item.ts)}</span>
      </article>
    )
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

  const model = models.find((entry) => entry.id === item.model)
  return (
    <article className="message message-assistant">
      <div className="assistant-avatar">
        <Logo size={22} />
      </div>
      <div className="assistant-content">
        <div className="assistant-head">
          <span className="assistant-name">Harness</span>
          {model && <span className="assistant-model mono">{model.name}</span>}
          <span className="assistant-time">{clockTime(item.ts)}</span>
          {item.streaming && <span className="streaming-dot" title="正在生成" />}
        </div>
        <div className="assistant-body">
          <Markdown source={item.text} />
          {item.streaming && <span className="stream-caret" />}
          {item.citations && item.citations.length > 0 && !item.streaming && (
            <CitationList citations={item.citations} />
          )}
        </div>
      </div>
    </article>
  )
}
