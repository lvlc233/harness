/**
 * 纯渲染：把一个 {@link TuiState} 压成一帧文本。
 *
 * 这里不碰终端、不读时间、不写 stdout：`main.ts` 负责清屏与光标定位，
 * `render.ts` 只按给定的 cols/rows 产出和终端一样高的行。每行都补齐到 cols，
 * 这样整帧覆盖写就能擦掉上一帧内容。宽度按码点数算，CJK 双宽字符会提前折行。
 *
 * 样式按段登记：折行、补齐、截断只碰正文，ANSI 在最后一步按段套上去，所以关掉
 * 颜色时的文本与带颜色时逐字相同，宽度契约不受样式影响。
 *
 * @module @new-harness/tui/render
 */

import { capabilityExpiry, capabilityLabel } from './app.ts'
import type { CapabilityView, Entry, TuiState } from './app.ts'

/** 工具卡最多展示的结果行；多出的行折成一行计数。 */
export const TOOL_RESULT_LINES = 6

/** 一帧的尺寸；`color` 省略时带 ANSI 样式，测试传 false 得到纯文本。 */
export interface FrameSize {
  /** 终端列数。 */
  readonly cols: number
  /** 终端行数。 */
  readonly rows: number
  /** 是否输出 ANSI 样式；默认 true。 */
  readonly color?: boolean
}

/** 一段文本的样式；`default` 是终端缺省色。 */
type Tone = 'default' | 'dim' | 'bold' | 'cyan' | 'green' | 'yellow' | 'red'

/** 每段都以重置开头，上一段的样式不会串到这段的补齐空格上。 */
const ANSI: Readonly<Record<Tone, string>> = Object.freeze({
  default: '\x1b[0m',
  dim: '\x1b[0m\x1b[2m',
  bold: '\x1b[0m\x1b[1m',
  cyan: '\x1b[0m\x1b[36m',
  green: '\x1b[0m\x1b[32m',
  yellow: '\x1b[0m\x1b[33m',
  red: '\x1b[0m\x1b[31m',
})

/** 区间 `[start, end)`（按码点）与样式。 */
interface Mark {
  /** 起点码点。 */
  readonly start: number
  /** 终点码点（不含）。 */
  readonly end: number
  /** 区间样式。 */
  readonly tone: Tone
}

/** 行内一段正文与样式。 */
/**
 * 登记一个样式区间。
 * @param start - 起点码点。
 * @param end - 终点码点（不含）。
 * @param tone - 区间样式。
 * @returns 区间。
 */
function mark(start: number, end: number, tone: Tone): Mark {
  return { start, end, tone }
}

/** 行内一段正文与样式。 */
interface Span {
  /** 未着色的正文。 */
  readonly text: string
  /** 段落样式。 */
  readonly tone: Tone
}

/** 一行正文与登记在它上面的样式区间。 */
interface Line {
  /** 未着色的正文。 */
  readonly text: string
  /** 样式区间。 */
  readonly marks: readonly Mark[]
}

/**
 * 把文本压成一行并截断，用于参数与提示。
 * @param text - 原始文本。
 * @param max - 最大码点数；超出时以 `…` 结尾。
 * @returns 单行摘要。
 */
function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const chars = [...flat]
  return chars.length > max ? `${chars.slice(0, Math.max(0, max - 1)).join('')}…` : flat
}

/**
 * 按码点截断，超长时以 `…` 结尾。
 * @param text - 原始行。
 * @param cols - 目标列数。
 * @returns 不宽于 cols 的行。
 */
function clamp(text: string, cols: number): string {
  const chars = [...text]
  return chars.length <= cols ? text : `${chars.slice(0, Math.max(0, cols - 1)).join('')}…`
}

/**
 * 按 cols 折行（按码点切）。
 * @param text - 原始文本。
 * @param cols - 目标列数；小于 1 时按 1 处理。
 * @returns 折好的行；空文本返回一个空串。
 */
function fold(text: string, cols: number): string[] {
  const width = Math.max(1, cols)
  const out: string[] = []
  for (const paragraph of text.split(/\r?\n/)) {
    const chars = [...paragraph]
    if (chars.length === 0) {
      out.push('')
      continue
    }
    for (let index = 0; index < chars.length; index += width) {
      out.push(chars.slice(index, index + width).join(''))
    }
  }
  return out
}

/**
 * 带前缀折行：首行挂 `prefix`，续行用等宽空格缩进对齐。
 * @param prefix - 首行前缀。
 * @param body - 正文。
 * @param cols - 目标列数。
 * @returns 折好的行。
 */
function foldPrefixed(prefix: string, body: string, cols: number): string[] {
  const pad = [...prefix].length
  const indent = ' '.repeat(pad)
  return fold(body, Math.max(1, cols - pad)).map((line, index) => (index === 0 ? prefix + line : indent + line))
}

/**
 * 找 `token` 在 `text` 里第一次出现的位置。
 * @param text - 正文。
 * @param token - 要找的片段。
 * @param tone - 命中区间的样式。
 * @returns 码点区间；找不到是 undefined。
 */
function find(text: string, token: string, tone: Tone): Mark | undefined {
  const at = text.indexOf(token)
  if (at < 0) return undefined
  const start = [...text.slice(0, at)].length
  return mark(start, start + [...token].length, tone)
}

/**
 * 渲染「前缀 + 正文」：前缀按 `head` 着色，正文缺省色，超长在正文上截断。
 *
 * 样式在前缀处收口，截断产生的 `…` 不会被前缀色带走。
 * @param prefix - 前缀。
 * @param body - 正文。
 * @param cols - 目标列数。
 * @param head - 前缀样式。
 * @returns 一行。
 */
function prefixed(prefix: string, body: string, cols: number, head: Tone): Line {
  const text = clamp(prefix + body, cols)
  const headEnd = Math.min([...text].length, [...prefix].length)
  return { text, marks: headEnd === 0 ? [] : [{ start: 0, end: headEnd, tone: head }] }
}

/**
 * 按区间拼段：没登记的区间用 `base`，最后补齐空格到 `cols`。
 * @param text - 正文。
 * @param marks - 样式区间。
 * @param base - 未登记区间与补齐空格的样式。
 * @param cols - 目标列数。
 * @returns 拼起来正好 cols 码点的段。
 */
function segments(text: string, marks: readonly Mark[], base: Tone, cols: number): Span[] {
  const chars = [...text].slice(0, cols)
  const out: Span[] = []
  let at = 0
  for (const mark of [...marks].sort((a, b) => a.start - b.start)) {
    if (mark.end <= at) continue
    if (mark.start > at) out.push({ text: chars.slice(at, mark.start).join(''), tone: base })
    out.push({ text: chars.slice(mark.start, mark.end).join(''), tone: mark.tone })
    at = mark.end
  }
  out.push({ text: chars.slice(at).join('') + ' '.repeat(cols - chars.length), tone: base })
  return out.filter((span) => span.text !== '')
}

/**
 * 把一行着色并补齐到 cols；关掉颜色时只拼正文。
 * @param line - 行正文与区间。
 * @param cols - 目标列数。
 * @param color - 是否输出 ANSI。
 * @returns 可直接写进帧的一行。
 */
function paint(line: Line, cols: number, color: boolean): string {
  const parts = segments(line.text, line.marks, 'default', cols)
  return color
    ? parts.map((part) => `${ANSI[part.tone]}${part.text}`).join('') + '\x1b[0m'
    : parts.map((part) => part.text).join('')
}

/**
 * 渲染一条对话区条目。
 * @param entry - 条目。
 * @param cols - 目标列数。
 * @returns 若干行。
 */
function entryLines(entry: Entry, cols: number): Line[] {
  if (entry.kind === 'user') return [prefixed('> ', entry.text, cols, 'cyan')]
  if (entry.kind === 'assistant') {
    const line = prefixed('assistant: ', entry.streaming ? entry.text + '▍' : entry.text, cols, 'dim')
    if (!entry.streaming) return [line]
    const cursor = find(line.text, '▍', 'cyan')
    return [{ text: line.text, marks: cursor === undefined ? line.marks : [...line.marks, cursor] }]
  }
  if (entry.kind === 'error') return [prefixed('[error] ', entry.text, cols, 'bold')]
  if (entry.kind === 'notice') return [prefixed('[notice] ', entry.text, cols, 'dim')]
  if (entry.kind === 'capability') return [prefixed('[cap] ', entry.text, cols, 'bold')]
  return toolLines(entry, cols)
}

/**
 * 渲染一张工具卡：头部（工具名 + 状态色）、参数（暗）、截断后的结果。
 * @param entry - 工具卡条目。
 * @param cols - 目标列数。
 * @returns 若干行。
 */
function toolLines(entry: Extract<Entry, { kind: 'tool' }>, cols: number): Line[] {
  const status = entry.status === 'running' ? 'running…' : entry.status === 'ok' ? 'ok' : 'error'
  const tone: Tone = entry.status === 'running' ? 'yellow' : entry.status === 'ok' ? 'green' : 'red'
  const name = `[tool] ${entry.name}`
  const head = clamp(`${name}  ${status}`, cols)
  const length = [...head].length
  const lines: Line[] = [
    {
      text: head,
      marks: ([
        { start: 0, end: Math.min(length, 7), tone: 'dim' },
        { start: 7, end: Math.min(length, [...name].length), tone: 'bold' },
        { start: Math.min(length, [...name].length), end: length, tone },
      ] as Mark[]).filter((mark) => mark.start < mark.end),
    },
    prefixed('  ', oneLine(entry.arguments, Math.max(4, cols)), cols, 'dim'),
  ]
  if (entry.result === undefined) {
    lines.push(prefixed('  ', '…', cols, 'dim'))
    return lines
  }
  const resultLines = entry.result === '' ? ['(no output)'] : entry.result.split(/\r?\n/)
  for (const resultLine of resultLines.slice(0, TOOL_RESULT_LINES)) {
    for (const line of foldPrefixed('  | ', resultLine, cols)) {
      lines.push({ text: line, marks: [{ start: 0, end: Math.min(4, [...line].length), tone: 'dim' }] })
    }
  }
  const hidden = resultLines.length - TOOL_RESULT_LINES
  if (hidden > 0) lines.push(prefixed('  | ', `… (+${hidden} lines)`, cols, 'dim'))
  return lines
}

/**
 * 渲染审批行：`approve?` 黄、命令加粗、`[y/N]` 黄。
 * @param command - 命令原文。
 * @param cols - 目标列数。
 * @returns 一行。
 */
function approvalLine(command: string, cols: number): Line {
  const text = clamp(`approve? ${oneLine(command, Math.max(16, cols))}  [y/N]`, cols)
  const length = [...text].length
  const tail = find(text, '[y/N]', 'yellow')
  return {
    text,
    marks: ([
      { start: 0, end: Math.min(9, length), tone: 'yellow' },
      { start: 9, end: tail?.start ?? length, tone: 'bold' },
      ...(tail === undefined ? [] : [tail]),
    ] as Mark[]).filter((mark) => mark.start < mark.end),
  }
}

/**
 * 渲染输入行：`› ` 青色，正文缺省色，尾部光标块。
 * @param input - 当前输入。
 * @param cols - 目标列数。
 * @returns 一行。
 */
function inputLine(input: string, cols: number): Line {
  return prefixed('› ', `${input}▏`, cols, 'cyan')
}

/**
 * 进度段：`step N`；没跑过步时为空，不显示假占位。
 * @param state - 当前状态。
 * @returns 进度文本；没有时是空串。
 */
function progressText(state: TuiState): string {
  return state.step === 0 ? '' : `step ${state.step}`
}

/**
 * 常驻能力行：正在生效的激活、仍活着的 preview 租约与结算条数。
 *
 * 它常驻在 header 下，所以用户离开 preview 命令之后仍能看到“还有一个试用在
 * 跑、几点到期”。这一行只投影 host 事实；没有能力记录时也显示计数 0。
 * @param view - 最近一次从 host 读到的能力快照。
 * @param cols - 目标列数。
 * @returns 一行。
 */
function capabilityLine(view: CapabilityView, cols: number): Line {
  const active = view.active.length === 0
    ? 'active 0'
    : `active ${view.active.length}: ${view.active.map(capabilityLabel).join(', ')}`
  const preview = view.previews.length === 0
    ? 'preview 0'
    : `preview ${view.previews.length}: ${view.previews.map((row) => `${capabilityLabel(row)}${capabilityExpiry(row)}`).join(', ')}`
  const settled = view.settlements.length === 0 ? '' : `  ·  settled ${view.settlements.length}`
  const text = clamp(`cap  ${active}  ·  ${preview}${settled}  ·  /cap`, cols)
  const end = [...text].length
  return { text, marks: end === 0 ? [] : [{ start: 0, end, tone: 'dim' }] }
}

/**
 * footer：运行状态（`ready` 绿、`working…` 黄）+ 步数进度 + 按键提示（暗）。
 * @param state - 当前状态。
 * @param cols - 目标列数。
 * @returns 一行。
 */
function footerLine(state: TuiState, cols: number): Line {
  const status = state.busy ? 'working…' : 'ready'
  const scrolled = state.follow ? '' : `scrolled ↑${state.scroll} · `
  const step = progressText(state)
  const progress = step === '' ? '' : `${step}  ·  `
  const hints = state.approval !== undefined
    ? 'y allow · n/Enter deny'
    : 'Enter send · PgUp/PgDn scroll · Ctrl-C cancel/quit · q quit'
  const text = clamp(`${status}  ·  ${scrolled}${progress}${hints}`, cols)
  const length = [...text].length
  const end = Math.min([...status].length, length)
  return {
    text,
    marks: ([
      { start: 0, end, tone: (state.busy ? 'yellow' : 'green') },
      { start: end, end: length, tone: 'dim' },
    ] as Mark[]).filter((mark) => mark.start < mark.end),
  }
}

/**
 * header：品牌加粗，会话/模型变暗，模式 id 青色。
 *
 * 先截断正文再登记样式，被截掉的段不会残留颜色。
 * @param state - 当前状态。
 * @param cols - 目标列数。
 * @returns 一行。
 */
function headerLine(state: TuiState, cols: number): Line {
  const brand = 'new-harness tui'
  const info = `  session ${state.sessionId}  ${state.provider}/${state.model}`
  const mode = state.mode === undefined ? '' : `  mode ${state.mode}`
  const text = clamp(`${brand}${info}${mode}`, cols)
  const length = [...text].length
  return {
    text,
    marks: ([
      { start: 0, end: Math.min(length, [...brand].length), tone: 'bold' },
      { start: [...brand].length, end: Math.min(length, [...brand, ...info].length), tone: 'dim' },
      { start: [...brand, ...info].length, end: length, tone: 'cyan' },
    ] as Mark[]).filter((mark) => mark.start < mark.end),
  }
}

/**
 * 渲染整帧。
 *
 * 布局自上而下：header、能力行（接了 host 时）、分隔线、对话区、审批行、输入行、
 * footer。对话区按 `follow`/`scroll` 取窗口，短帧用空行补足，保证返回值正好
 * `rows` 行、每行正好 `cols` 个码点（带 ANSI 时可见宽度不变）。
 * @param state - 要渲染的状态。
 * @param size - 终端尺寸；`cols`/`rows` 非法时回落到 80×24 的下限。
 * @returns 多行文本，不含结尾换行。
 */
export function renderFrame(state: TuiState, size: FrameSize): string {
  const cols = Math.max(20, Math.trunc(size.cols) || 80)
  const rows = Math.max(4, Math.trunc(size.rows) || 24)
  const color = size.color !== false

  const headers: Line[] = state.capability === undefined
    ? [headerLine(state, cols)]
    : [headerLine(state, cols), capabilityLine(state.capability, cols)]
  const rule: Line = { text: '─'.repeat(cols), marks: [{ start: 0, end: cols, tone: 'dim' }] }

  const body: Line[] = []
  for (const entry of state.entries) body.push(...entryLines(entry, cols))
  if (body.length === 0) body.push(prefixed('', '(no messages yet — type a message and press Enter)', cols, 'dim'))

  const approval = state.approval === undefined ? [] : [approvalLine(state.approval.command, cols)]
  const chrome = headers.length + 1 + approval.length + 1 + 1
  const bodyRows = Math.max(1, rows - chrome)

  const maxScroll = Math.max(0, body.length - bodyRows)
  const hidden = state.follow ? 0 : Math.min(Math.max(0, state.scroll), maxScroll)
  const start = Math.max(0, body.length - bodyRows - hidden)
  const visible = body.slice(start, start + bodyRows)
  while (visible.length < bodyRows) visible.push({ text: '', marks: [] })

  const lines = [...headers, rule, ...visible, ...approval, inputLine(state.input, cols), footerLine(state, cols)]
  return lines
    .slice(0, rows)
    .map((line) => paint(line, cols, color))
    .join('\n')
}
