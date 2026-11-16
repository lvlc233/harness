import { useMemo, useState } from 'react'
import {
  Bot,
  ChevronRight,
  CircleAlert,
  Clock3,
  ExternalLink,
  FilePenLine,
  FilePlus2,
  FileText,
  FolderSearch,
  Globe2,
  Loader2,
  Plug,
  Search,
  SquareTerminal,
  Wrench,
} from 'lucide-react'
import type { DiffLine, ToolKind, ToolRun } from '../../types'
import { cn, formatDurationMs } from '../../lib/format'

const icons: Record<ToolKind, typeof FileText> = {
  read: FileText,
  grep: Search,
  glob: FolderSearch,
  edit: FilePenLine,
  write: FilePlus2,
  bash: SquareTerminal,
  web: Globe2,
  subagent: Bot,
  mcp: Plug,
  todo: Wrench,
  think: Bot,
  artifact: FileText,
}

const tone: Record<ToolKind, string> = {
  read: 'info',
  grep: 'info',
  glob: 'info',
  edit: 'accent',
  write: 'accent',
  bash: 'success',
  web: 'violet',
  subagent: 'violet',
  mcp: 'warning',
  todo: 'muted',
  think: 'muted',
  artifact: 'accent',
}

export function DiffView({ lines, compact = false }: { lines: DiffLine[]; compact?: boolean }) {
  const visible = useMemo(() => (compact ? lines.slice(0, 10) : lines), [lines, compact])
  return (
    <div className={cn('diff-view', compact && 'compact')}>
      {visible.map((line, index) => {
        const blank = line.text.trim() === ''
        return (
          <div
            className={cn('diff-line', line.type, blank && 'blank')}
            key={`${index}-${line.text.slice(0, 12)}`}
          >
            <span className="diff-no">{line.type === 'add' ? '' : (line.oldNo ?? '')}</span>
            <span className="diff-no">{line.type === 'del' ? '' : (line.newNo ?? '')}</span>
            <span className="diff-sign">
              {blank ? '' : line.type === 'add' ? '+' : line.type === 'del' ? '−' : line.type === 'hunk' ? '' : ' '}
            </span>
            <span className="diff-text">{line.text || ' '}</span>
          </div>
        )
      })}
      {compact && lines.length > visible.length && (
        <div className="diff-more">还有 {lines.length - visible.length} 行…</div>
      )}
    </div>
  )
}

export function ToolCard({ tool, defaultOpen = false }: { tool: ToolRun; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen || tool.kind === 'edit' || tool.kind === 'write')
  const Icon = icons[tool.kind] ?? Wrench
  const duration = tool.endedAt ? formatDurationMs(tool.endedAt - tool.startedAt) : undefined
  const hasBody = Boolean(tool.output || tool.diff?.length || tool.sources?.length || tool.detail)

  return (
    <div className="tool-card" data-kind={tool.kind} data-status={tool.status}>
      <button
        type="button"
        className="tool-head"
        onClick={() => hasBody && setOpen((value) => !value)}
        aria-expanded={hasBody ? open : undefined}
      >
        <span className={cn('tool-icon', tone[tool.kind])}>
          <Icon size={13} strokeWidth={1.8} />
        </span>
        <span className="tool-label">
          <span className="tool-verb">{tool.label}</span>
          {tool.target && <span className="tool-target mono">{tool.target}</span>}
        </span>
        <span className="tool-aside">
          {tool.meta && <span className="tool-meta">{tool.meta}</span>}
          {tool.status === 'running' ? (
            <span className="tool-state running">
              <Loader2 size={11} className="spin" />
              {tool.kind === 'subagent' && tool.progress ? `${tool.progress}%` : '运行中'}
            </span>
          ) : tool.status === 'stopped' ? (
            <span className="tool-state stopped">
              <span className="dot" /> 已停止
            </span>
          ) : tool.status === 'error' ? (
            <span className="tool-state error">
              <CircleAlert size={11} /> 失败
            </span>
          ) : tool.status === 'waiting' ? (
            <span className="tool-state waiting">
              <Clock3 size={11} /> 等待
            </span>
          ) : (
            <span className="tool-state done">
              {duration && <span className="tool-duration mono">{duration}</span>}
              <span className="dot" />
            </span>
          )}
          {hasBody && <ChevronRight size={13} className={cn('tool-chev', open && 'open')} />}
        </span>
      </button>

      {tool.kind === 'subagent' && (
        <div className="subagent-body">
          <div className="subagent-meta">
            <span className="subagent-name">
              <Bot size={12} /> {tool.agentName ?? tool.target}
            </span>
            <span className="subagent-progress mono">{tool.progress ?? 100}%</span>
          </div>
          <div className="progress-track">
            <i style={{ width: `${tool.progress ?? 100}%` }} />
          </div>
          {tool.detail && <p className="subagent-detail">{tool.detail}</p>}
        </div>
      )}

      {open && hasBody && tool.kind !== 'subagent' && (
        <div className="tool-body">
          {tool.diff && tool.diff.length > 0 && <DiffView lines={tool.diff} />}
          {tool.input && <pre className="tool-code">{tool.input}</pre>}
          {tool.output && <pre className="tool-code output">{tool.output}</pre>}
          {tool.sources && tool.sources.length > 0 && (
            <div className="tool-sources">
              {tool.sources.map((source) => (
                <a
                  className="source-row"
                  key={source.url}
                  href={source.url}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  <span className="source-favicon">{source.domain.slice(0, 1).toUpperCase()}</span>
                  <span className="source-title">{source.title}</span>
                  <span className="source-domain mono">{source.domain}</span>
                  <ExternalLink size={11} />
                </a>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
