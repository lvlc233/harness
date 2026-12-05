import { useMemo, useState } from 'react'
import {
  Bot,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  CircleDashed,
  Clock3,
  ExternalLink,
  FilePenLine,
  FilePlus2,
  FileText,
  Folder,
  FolderSearch,
  Globe2,
  ListChecks,
  Loader2,
  Plug,
  Search,
  SquareTerminal,
  Wrench,
} from 'lucide-react'
import type { DiffLine, ToolKind, ToolRun } from '@new-harness/client-ui-core/types'
import { cn, formatDurationMs } from '@new-harness/client-ui-core/format'
import { AttachmentThumb } from './AttachmentImage'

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
  plan: ListChecks,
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
  plan: 'accent',
}

type JsonObject = Record<string, unknown>

/**
 * Tool input/output are raw strings: running calls carry the argument JSON,
 * finished calls carry the result text (or an error envelope). Everything
 * below degrades to plain text when the payload is not JSON.
 */
function parseValue(text: string | undefined): unknown {
  if (!text) return undefined
  const trimmed = text.trim()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    return undefined
  }
}

function asObject(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function byteLength(text: string) {
  return new TextEncoder().encode(text).length
}

function formatBytes(value: number) {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`
  return `${(value / (1024 * 1024)).toFixed(1)} MB`
}

function lineCount(text: string) {
  return text ? text.split(/\r?\n/).length : 0
}

function firstLine(text: string) {
  return (
    text
      .split(/\r?\n/)
      .find((line) => line.trim().length > 0)
      ?.trim() ?? ''
  )
}

function clipped(text: string, max = 120) {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine
}

/** Tool name without the call-id suffix the kernel appends to activity labels. */
function toolId(tool: ToolRun) {
  return tool.label.split(' · ')[0].trim()
}

type ToolFailure = { code?: string; message: string }

function toolFailure(tool: ToolRun): ToolFailure | undefined {
  if (tool.status !== 'error') return undefined
  const parsed = asObject(parseValue(tool.output))
  const error = asObject(parsed?.error)
  if (error) {
    const code = asString(error.code)
    const message = asString(error.message) ?? asString(error.error) ?? '工具执行失败'
    return code ? { code, message } : { message }
  }
  const raw = tool.output?.trim()
  return raw ? { message: raw } : { message: '工具执行失败' }
}

/** Compact one-line result summary shown in the card header. */
function toolSummary(tool: ToolRun): string | undefined {
  const name = toolId(tool)
  const output = parseValue(tool.output)
  switch (name) {
    case 'list': {
      const entries = asObject(output)?.entries
      return Array.isArray(entries) ? `${entries.length} 项` : undefined
    }
    case 'glob': {
      const paths = asObject(output)?.paths
      return Array.isArray(paths) ? `${paths.length} 个文件` : undefined
    }
    case 'search':
      return Array.isArray(output) ? `${output.length} 处匹配` : undefined
    case 'read':
    case 'read_output':
    case 'read_resource':
    case 'read_skill': {
      // A read result is always text; do not JSON-parse the file body.
      const text = tool.output ?? asString(asObject(output)?.text)
      return text === undefined ? undefined : `${lineCount(text)} 行 · ${formatBytes(byteLength(text))}`
    }
    case 'stat': {
      const size = asNumber(asObject(output)?.size)
      return size === undefined ? undefined : formatBytes(size)
    }
    case 'write':
    case 'edit':
    case 'mkdir': {
      const args = asObject(parseValue(tool.input))
      if (name === 'mkdir') return tool.status === 'done' ? '已创建' : tool.meta
      if (name === 'edit' && args) {
        const previous = asString(args.old) ?? ''
        const next = asString(args.replacement) ?? ''
        return `替换 ${byteLength(previous)} → ${byteLength(next)} 字节`
      }
      const text = asString(args?.text)
      if (text !== undefined) return `${lineCount(text)} 行 · ${formatBytes(byteLength(text))}`
      return tool.output ? clipped(tool.output, 48) : tool.meta
    }
    case 'terminal':
      return tool.status === 'done' ? '退出码 0' : undefined
    case 'start_job':
    case 'get_job':
    case 'wait_job':
    case 'cancel_job': {
      const job = asObject(output)
      if (!job) return undefined
      const status = asString(job.status)
      const exit = asNumber(job.exitCode)
      return [status, exit === undefined ? undefined : `exit ${exit}`].filter(Boolean).join(' · ')
    }
    case 'web_fetch': {
      const data = asObject(output)
      if (!data) return undefined
      const status = asNumber(data.status)
      const bytes = asNumber(data.bytes)
      return [status === undefined ? undefined : `HTTP ${status}`, bytes === undefined ? undefined : formatBytes(bytes)]
        .filter(Boolean)
        .join(' · ')
    }
    case 'get_plan':
    case 'update_plan': {
      const steps = asObject(asObject(output)?.plan)?.steps ?? asObject(parseValue(tool.input))?.steps
      return Array.isArray(steps) ? `${steps.length} 步` : undefined
    }
    default:
      return tool.meta
  }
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

function ToolMore({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="tool-more" onClick={onClick}>
      {label}
    </button>
  )
}

/** Monospace output with a bounded number of visible lines. */
function TextBlock({
  text,
  variant,
  limit = 24,
  fromEnd = false,
}: {
  text: string
  variant?: 'error'
  limit?: number
  fromEnd?: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const lines = useMemo(() => text.replace(/\s+$/, '').split(/\r?\n/), [text])
  const collapsible = lines.length > limit
  const shown =
    expanded || !collapsible
      ? lines
      : fromEnd
        ? lines.slice(lines.length - limit)
        : lines.slice(0, limit)
  return (
    <>
      <pre className={cn('tool-code', variant === 'error' && 'error')}>
        {shown.join('\n') || '(无输出)'}
      </pre>
      {collapsible && (
        <ToolMore
          label={expanded ? '收起' : `展开其余 ${lines.length - limit} 行`}
          onClick={() => setExpanded((value) => !value)}
        />
      )}
    </>
  )
}

function ReadView({ text }: { text: string }) {
  return (
    <>
      <div className="tool-io-meta mono">
        {lineCount(text)} 行 · {formatBytes(byteLength(text))}
      </div>
      <TextBlock text={text} limit={16} />
    </>
  )
}

function ListView({ data }: { data: JsonObject }) {
  const [expanded, setExpanded] = useState(false)
  const entries = useMemo(() => {
    const raw = Array.isArray(data.entries) ? data.entries : []
    return raw
      .map((entry) => asObject(entry))
      .filter((entry): entry is JsonObject => Boolean(entry))
      .sort(
        (a, b) =>
          Number(b.directory === true) - Number(a.directory === true) ||
          (asString(a.name) ?? '').localeCompare(asString(b.name) ?? ''),
      )
  }, [data.entries])
  const cap = 10
  const shown = expanded ? entries : entries.slice(0, cap)
  const directories = entries.filter((entry) => entry.directory === true).length
  const path = asString(data.path)
  return (
    <>
      <div className="tool-io-meta">
        <span className="mono">{path || '工作区根目录'}</span>
        <span>
          {directories} 个目录 · {entries.length - directories} 个文件
        </span>
        {data.truncated === true && <span className="tool-flag">已截断</span>}
      </div>
      <div className="tool-list">
        {shown.map((entry, index) => {
          const isDirectory = entry.directory === true
          return (
            <div className="tool-list-row" key={asString(entry.path) ?? `${index}`}>
              {isDirectory ? <Folder size={11} strokeWidth={1.7} /> : <FileText size={11} strokeWidth={1.7} />}
              <span className="tool-list-name">{asString(entry.name) ?? ''}</span>
              {isDirectory && <span className="tool-list-tag mono">目录</span>}
              {entry.link === true && <span className="tool-list-tag mono">链接</span>}
            </div>
          )
        })}
      </div>
      {entries.length > cap && (
        <ToolMore
          label={expanded ? '收起' : `展开其余 ${entries.length - cap} 项`}
          onClick={() => setExpanded((value) => !value)}
        />
      )}
    </>
  )
}

function PathsView({ paths, pattern }: { paths: string[]; pattern?: string }) {
  const [expanded, setExpanded] = useState(false)
  const cap = 12
  const shown = expanded ? paths : paths.slice(0, cap)
  return (
    <>
      <div className="tool-io-meta">
        {pattern && <span className="mono">{pattern}</span>}
        <span>{paths.length} 个文件</span>
      </div>
      <div className="tool-paths">
        {shown.map((path) => (
          <div className="tool-path-row mono" key={path}>
            {path}
          </div>
        ))}
      </div>
      {paths.length > cap && (
        <ToolMore
          label={expanded ? '收起' : `展开其余 ${paths.length - cap} 个文件`}
          onClick={() => setExpanded((value) => !value)}
        />
      )}
    </>
  )
}

function SearchView({ matches, query }: { matches: JsonObject[]; query?: string }) {
  const [expanded, setExpanded] = useState(false)
  const cap = 8
  const shown = expanded ? matches : matches.slice(0, cap)
  return (
    <>
      <div className="tool-io-meta">
        {query && <span className="mono">{query}</span>}
        <span>{matches.length} 处匹配</span>
      </div>
      <div className="tool-search">
        {shown.map((match, index) => (
          <div className="tool-search-row" key={`${asString(match.path) ?? index}:${asNumber(match.line) ?? index}`}>
            <div className="tool-search-head mono">
              {asString(match.path) ?? ''}
              {asNumber(match.line) !== undefined && <span className="tool-search-line">:{asNumber(match.line)}</span>}
            </div>
            <div className="tool-search-text mono">{asString(match.text) ?? ''}</div>
          </div>
        ))}
      </div>
      {matches.length > cap && (
        <ToolMore
          label={expanded ? '收起' : `展开其余 ${matches.length - cap} 处`}
          onClick={() => setExpanded((value) => !value)}
        />
      )}
    </>
  )
}

function StatView({ data }: { data: JsonObject }) {
  const rows: Array<[string, string]> = []
  const kind = asString(data.kind)
  if (kind) rows.push(['类型', kind])
  const size = asNumber(data.size)
  if (size !== undefined) rows.push(['大小', formatBytes(size)])
  const modified = asString(data.modifiedAt)
  if (modified) rows.push(['修改时间', modified.replace('T', ' ').replace(/\.\d+Z$/, ' UTC')])
  const path = asString(data.path)
  if (path) rows.push(['路径', path])
  return (
    <div className="tool-kv">
      {rows.map(([key, value]) => (
        <div className="tool-kv-row" key={key}>
          <span className="tool-kv-key">{key}</span>
          <span className="tool-kv-val mono">{value}</span>
        </div>
      ))}
    </div>
  )
}

function CommandView({ command }: { command?: string }) {
  if (!command) return null
  return (
    <div className="tool-cmd">
      <span className="tool-cmd-sign mono">$</span>
      <span className="tool-cmd-text mono">{command}</span>
    </div>
  )
}

function ChangeView({ tool, args }: { tool: ToolRun; args?: JsonObject }) {
  const path = asString(args?.path) ?? tool.target
  const written = asString(tool.output)
  const content = asString(args?.text) ?? asString(args?.replacement)
  let meta = ''
  if (args) {
    if (toolId(tool) === 'edit') {
      const previous = asString(args.old) ?? ''
      const next = asString(args.replacement) ?? ''
      meta = `替换 ${byteLength(previous)} 字节 → ${byteLength(next)} 字节`
    } else if (content !== undefined) {
      meta = `${lineCount(content)} 行 · ${formatBytes(byteLength(content))}`
    }
  }
  if (!meta && written) meta = clipped(written, 64)
  return (
    <>
      <div className="tool-io-meta">
        {path && <span className="mono">{path}</span>}
        {meta && <span>{meta}</span>}
        {asObject(parseValue(tool.output))?.created === true && <span className="tool-flag">已创建</span>}
      </div>
      {tool.diff && tool.diff.length > 0 ? (
        <DiffView lines={tool.diff} />
      ) : content !== undefined ? (
        <TextBlock text={content} limit={10} />
      ) : written ? (
        <TextBlock text={written} limit={4} />
      ) : null}
    </>
  )
}

function TerminalView({
  tool,
  args,
  output,
}: {
  tool: ToolRun
  args?: JsonObject
  output: unknown
}) {
  const command = asString(args?.command) ?? asString(args?.command_line) ?? tool.target
  // Terminal results are raw stdout, not JSON.
  const text = tool.output ?? asString(output)
  return (
    <>
      <CommandView command={command} />
      {text ? (
        <TextBlock text={text} limit={18} fromEnd />
      ) : (
        <div className="tool-io-meta">运行中，等待输出…</div>
      )}
    </>
  )
}

function JobView({ args, data }: { args?: JsonObject; data: JsonObject }) {
  const command = asString(data.command) ?? asString(args?.command)
  const status = asString(data.status)
  const exit = asNumber(data.exitCode)
  const output = asString(data.output) ?? ''
  const failed = status === 'failed' || (exit !== undefined && exit !== 0)
  return (
    <>
      <CommandView command={command} />
      <div className="tool-io-meta">
        <span className="mono">{status ?? '运行中'}</span>
        {exit !== undefined && <span>exit {exit}</span>}
      </div>
      {output ? (
        <TextBlock text={output} limit={16} fromEnd variant={failed ? 'error' : undefined} />
      ) : (
        <div className="tool-io-meta">还没有输出。</div>
      )}
    </>
  )
}

function WebView({
  tool,
  args,
  data,
}: {
  tool: ToolRun
  args?: JsonObject
  data?: JsonObject
}) {
  const url = asString(data?.url) ?? asString(args?.url) ?? tool.target
  const status = asNumber(data?.status)
  const bytes = asNumber(data?.bytes)
  const text = asString(data?.text) ?? ''
  const lines = text.split(/\r?\n/)
  const preview = firstLine(text)
  const remainder = lines.slice(1).join('\n').replace(/\s+$/, '')
  return (
    <>
      <div className="tool-io-meta">
        {url && <span className="tool-url mono">{url}</span>}
        <span>
          {[status === undefined ? undefined : `HTTP ${status}`, bytes === undefined ? undefined : formatBytes(bytes), data?.truncated === true ? '已截断' : undefined]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </div>
      {preview && <div className="tool-web-preview mono">{clipped(preview, 180)}</div>}
      {remainder && <TextBlock text={remainder} limit={8} />}
    </>
  )
}

const planStatusLabel: Record<string, string> = {
  completed: '完成',
  in_progress: '进行中',
  pending: '待处理',
}

function PlanView({ tool, args, output }: { tool: ToolRun; args?: JsonObject; output: unknown }) {
  const plan = asObject(asObject(output)?.plan)
  const rawSteps = plan?.steps ?? args?.steps
  const steps = (Array.isArray(rawSteps) ? rawSteps : [])
    .map((step) => asObject(step))
    .filter((step): step is JsonObject => Boolean(step))
  const explanation = asString(plan?.explanation) ?? asString(args?.explanation)
  const version = asNumber(plan?.version)
  return (
    <>
      <div className="tool-io-meta">
        <span className="mono">{toolId(tool)}</span>
        {version !== undefined && <span>v{version}</span>}
        <span>{steps.length} 步</span>
      </div>
      {steps.length === 0 ? (
        <div className="tool-io-meta">还没有计划。</div>
      ) : (
        <div className="tool-plan">
          {steps.map((step, index) => {
            const status = asString(step.status) ?? 'pending'
            const Icon =
              status === 'completed' ? CheckCircle2 : status === 'in_progress' ? Loader2 : CircleDashed
            return (
              <div className="tool-plan-step" data-status={status} key={`${index}-${asString(step.step) ?? ''}`}>
                <Icon size={11} className={status === 'in_progress' ? 'spin' : undefined} />
                <span className="tool-plan-text">{asString(step.step) ?? ''}</span>
                <span className="tool-plan-state mono">{planStatusLabel[status] ?? status}</span>
              </div>
            )
          })}
        </div>
      )}
      {explanation && <div className="tool-plan-note">{explanation}</div>}
    </>
  )
}

function RawView({ tool, output }: { tool: ToolRun; output: unknown }) {
  if (tool.output) {
    return (
      <>
        <div className="tool-io-meta mono">原始输出</div>
        <TextBlock text={tool.output} limit={20} />
      </>
    )
  }
  if (output !== undefined) {
    return <TextBlock text={JSON.stringify(output, null, 2)} limit={20} />
  }
  if (tool.input) {
    return (
      <>
        <div className="tool-io-meta mono">参数</div>
        <TextBlock text={tool.input} limit={10} />
      </>
    )
  }
  return <div className="tool-io-meta">没有更多输出。</div>
}

function ToolBody({ tool, failure }: { tool: ToolRun; failure?: ToolFailure }) {
  const args = useMemo(() => asObject(parseValue(tool.input)), [tool.input])
  const output = useMemo(() => parseValue(tool.output), [tool.output])
  const command = asString(args?.command) ?? asString(args?.command_line)

  if (failure) {
    return (
      <div className="tool-failure">
        <div className="tool-failure-head">
          <CircleAlert size={12} />
          <span className="mono">{failure.code ?? '工具失败'}</span>
          <span className="tool-failure-summary">{firstLine(failure.message)}</span>
        </div>
        <CommandView command={command} />
        <TextBlock text={failure.message} variant="error" limit={12} />
      </div>
    )
  }

  switch (toolId(tool)) {
    case 'list': {
      const data = asObject(output)
      if (data && Array.isArray(data.entries)) return <ListView data={data} />
      break
    }
    case 'glob': {
      const paths = asObject(output)?.paths
      if (Array.isArray(paths)) {
        return (
          <PathsView
            paths={paths.filter((path): path is string => typeof path === 'string')}
            pattern={asString(args?.pattern)}
          />
        )
      }
      break
    }
    case 'search': {
      if (Array.isArray(output)) {
        return (
          <SearchView
            matches={output
              .map((match) => asObject(match))
              .filter((match): match is JsonObject => Boolean(match))}
            query={asString(args?.query)}
          />
        )
      }
      break
    }
    case 'read':
    case 'read_output':
    case 'read_resource':
    case 'read_skill': {
      const text = tool.output ?? asString(asObject(output)?.text)
      if (text !== undefined) return <ReadView text={text} />
      break
    }
    case 'stat': {
      const data = asObject(output)
      if (data) return <StatView data={data} />
      break
    }
    case 'write':
    case 'edit':
    case 'mkdir':
      return <ChangeView tool={tool} args={args} />
    case 'terminal':
      return <TerminalView tool={tool} args={args} output={output} />
    case 'start_job':
    case 'get_job':
    case 'wait_job':
    case 'cancel_job': {
      const data = asObject(output)
      if (data) return <JobView args={args} data={data} />
      break
    }
    case 'web_fetch': {
      const data = asObject(output)
      return <WebView tool={tool} args={args} data={data} />
    }
    case 'get_plan':
    case 'update_plan':
      return <PlanView tool={tool} args={args} output={output} />
    default:
      break
  }

  if (tool.diff && tool.diff.length > 0) return <DiffView lines={tool.diff} />
  if (tool.kind === 'bash' && tool.output) {
    return <TerminalView tool={tool} args={args} output={output} />
  }
  return <RawView tool={tool} output={output} />
}

export function ToolCard({ tool, defaultOpen = false }: { tool: ToolRun; defaultOpen?: boolean }) {
  const failure = toolFailure(tool)
  const summary = failure ? undefined : toolSummary(tool)
  const [manual, setManual] = useState<boolean | null>(null)
  // 工具返回图片时卡片默认展开：缩略图就是这次调用的主要结果。
  const images = tool.attachments?.filter((attachment) => attachment.kind === 'image' && attachment.ref !== undefined) ?? []
  const autoOpen = defaultOpen || tool.kind === 'edit' || tool.kind === 'write' || Boolean(failure) || images.length > 0
  const open = manual ?? autoOpen
  const Icon = icons[tool.kind] ?? Wrench
  const duration = tool.endedAt ? formatDurationMs(tool.endedAt - tool.startedAt) : undefined
  const hasBody = Boolean(
    failure || tool.output || tool.diff?.length || tool.sources?.length || tool.detail || tool.input || images.length > 0,
  )

  return (
    <div className="tool-card" data-kind={tool.kind} data-status={tool.status}>
      <button
        type="button"
        className="tool-head"
        onClick={() => hasBody && setManual(!open)}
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
          {failure ? (
            <span className="tool-error-digest" title={failure.message}>
              <span className="tool-error-code mono">{failure.code ?? 'error'}</span>
              <span className="tool-error-text">{firstLine(failure.message)}</span>
            </span>
          ) : summary ? (
            <span className="tool-meta">{summary}</span>
          ) : tool.meta ? (
            <span className="tool-meta">{tool.meta}</span>
          ) : null}
          {tool.status === 'running' ? (
            <span className="tool-state running">
              <Loader2 size={11} className="spin" />
              {tool.kind === 'subagent' && tool.progress !== undefined ? `${tool.progress}%` : '运行中'}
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
            {/* 服务端没有报告进度时不画百分比与进度条，避免把未知显示成 100%。 */}
            <span className="subagent-progress mono">
              {tool.progress === undefined ? '进度未知' : `${tool.progress}%`}
            </span>
          </div>
          {tool.progress !== undefined && (
            <div className="progress-track">
              <i style={{ width: `${tool.progress}%` }} />
            </div>
          )}
          {tool.detail && <p className="subagent-detail">{tool.detail}</p>}
        </div>
      )}

      {open && hasBody && tool.kind !== 'subagent' && (
        <div className="tool-body">
          {images.length > 0 && (
            <div className="tool-images">
              {images.map((attachment) => (
                <AttachmentThumb key={attachment.id} attachment={attachment} className="tool-image" zoomable />
              ))}
            </div>
          )}
          <ToolBody tool={tool} failure={failure} />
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
