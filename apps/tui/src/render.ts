/**
 * 纯渲染：把一个 {@link TuiState} 压成一帧文本。
 *
 * 这里不碰终端、不读时间、不写 stdout：`main.ts` 负责清屏与光标定位，
 * `render.ts` 只按给定的 cols/rows 产出和终端一样高的行。每行都补齐到 cols，
 * 这样整帧覆盖写就能擦掉上一帧内容。宽度按码点数算，CJK 双宽字符会提前折行。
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

/** 一行文本的样式；样式只包整行，不影响折行宽度。 */
type Tone = 'default' | 'dim' | 'bold' | 'cyan' | 'green' | 'yellow' | 'red'

/** 一行的正文与样式。 */
interface Line {
  /** 未着色的正文。 */
  readonly text: string
  /** 整行的样式。 */
  readonly tone: Tone
}

/** 各样式对应的 ANSI 起始序列；`default` 为空串。 */
const ANSI: Readonly<Record<Tone, string>> = Object.freeze({
  default: '',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
})

/**
 * 把一段可能含换行的文本拆成按 cols 折行的行（按码点切，不按显示宽度）。
 * @param text - 原始文本。
 * @param cols - 目标列数；小于 1 时按 1 处理。
 * @returns 折好的行；空文本时返回一个空串。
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
 * 带前缀折行：第一行用 `prefix`，后续行用等宽空格缩进，保持对齐。
 * @param prefix - 首行前缀。
 * @param text - 正文。
 * @param cols - 目标列数。
 * @returns 折好的行。
 */
function foldPrefixed(prefix: string, text: string, cols: number): string[] {
  const indent = ' '.repeat([...prefix].length)
  const lines = fold(text, Math.max(1, cols - [...prefix].length))
  return lines.map((line, index) => (index === 0 ? prefix + line : indent + line))
}

/**
 * 把文本压成单行并截断，用于参数与提示。
 * @param text - 原始文本。
 * @param max - 最大码点数。
 * @returns 单行摘要。
 */
function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const chars = [...flat]
  return chars.length > max ? `${chars.slice(0, Math.max(0, max - 1)).join('')}…` : flat
}

/**
 * 截断一行到 cols 个码点，超长时以 `…` 结尾。
 * @param text - 原始行。
 * @param cols - 目标列数。
 * @returns 可安全放下的行。
 */
function clampLine(text: string, cols: number): string {
  const chars = [...text]
  if (chars.length <= cols) return text
  return `${chars.slice(0, Math.max(0, cols - 1)).join('')}…`
}

/**
 * 把一行补齐/截断到 cols 个码点。
 * @param text - 原始行。
 * @param cols - 目标列数。
 * @returns 正好 cols 宽的行。
 */
function fit(text: string, cols: number): string {
  const chars = [...text]
  if (chars.length >= cols) return chars.slice(0, cols).join('')
  return text + ' '.repeat(cols - chars.length)
}

/**
 * 按行的样式着色并补齐宽度。
 * @param line - 行正文与样式。
 * @param cols - 目标列数。
 * @param color - 是否输出 ANSI。
 * @returns 可直接写进帧的一行。
 */
function paint(line: Line, cols: number, color: boolean): string {
  const body = fit(line.text, cols)
  if (!color) return body
  const start = ANSI[line.tone]
  return start === '' ? body : `${start}${body}\x1b[0m`
}

/**
 * 渲染一条对话区条目。
 * @param entry - 条目。
 * @param cols - 目标列数。
 * @returns 若干行。
 */
function entryLines(entry: Entry, cols: number): Line[] {
  if (entry.kind === 'user') {
    return foldPrefixed('> ', entry.text, cols).map((text) => ({ text, tone: 'cyan' }))
  }
  if (entry.kind === 'assistant') {
    const marker = entry.streaming ? '▍' : ''
    const lines = foldPrefixed('assistant: ', entry.text + marker, cols)
    return lines.map((text) => ({ text, tone: 'green' }))
  }
  if (entry.kind === 'error') {
    return foldPrefixed('[error] ', entry.text, cols).map((text) => ({ text, tone: 'red' }))
  }
  if (entry.kind === 'notice') {
    return foldPrefixed('[notice] ', entry.text, cols).map((text) => ({ text, tone: 'dim' }))
  }
  if (entry.kind === 'capability') {
    const tone: Tone = entry.severity === 'error' ? 'red' : 'cyan'
    return foldPrefixed('[cap] ', entry.text, cols).map((text) => ({ text, tone }))
  }
  return toolLines(entry, cols)
}

/**
 * 渲染一张工具卡：头部、参数、截断后的结果。
 * @param entry - 工具卡条目。
 * @param cols - 目标列数。
 * @returns 若干行。
 */
function toolLines(entry: Extract<Entry, { kind: 'tool' }>, cols: number): Line[] {
  const status = entry.status === 'running' ? 'running…' : entry.status === 'ok' ? 'ok' : 'error'
  const tone: Tone = entry.status === 'running' ? 'yellow' : entry.status === 'ok' ? 'green' : 'red'
  const lines: Line[] = [
    { text: clampLine(`[tool] ${entry.name}  ${status}`, cols), tone },
    { text: clampLine(`  ${oneLine(entry.arguments, Math.max(4, cols - 4))}`, cols), tone: 'dim' },
  ]
  if (entry.result === undefined) {
    lines.push({ text: clampLine('  …', cols), tone: 'dim' })
    return lines
  }
  const resultLines = entry.result.split(/\r?\n/)
  const shown = resultLines.length === 0 ? [''] : resultLines.slice(0, TOOL_RESULT_LINES)
  if (shown.length === 1 && shown[0] === '') shown[0] = '(no output)'
  const resultTone: Tone = entry.status === 'error' ? 'red' : 'dim'
  for (const resultLine of shown) {
    for (const text of foldPrefixed('  | ', resultLine, cols)) lines.push({ text, tone: resultTone })
  }
  const hidden = resultLines.length - shown.length
  if (hidden > 0) {
    lines.push({ text: clampLine(`  | … (+${hidden} lines)`, cols), tone: 'dim' })
  }
  return lines
}

/**
 * 渲染审批行：命令原文 + `[y/N]`。
 * @param command - 命令原文。
 * @param cols - 目标列数。
 * @returns 若干行。
 */
function approvalLines(command: string, cols: number): Line[] {
  const summary = oneLine(command, Math.max(16, cols * 2))
  return foldPrefixed('approve? ', `${summary}  [y/N]`, cols).map((text) => ({ text, tone: 'yellow' }))
}

/**
 * 渲染输入行（含光标块）。
 * @param input - 当前输入。
 * @param cols - 目标列数。
 * @returns 若干行。
 */
function inputLines(input: string, cols: number): Line[] {
  const text = `> ${input}▏`
  return foldPrefixed('', text, cols).map((line) => ({ text: line, tone: 'default' }))
}

/**
 * 渲染进度段：`step N`。
 *
 * 没有 `step/start` 事实（还没跑过、或老日志没带步号）时整段为空，不显示假占位。
 * @param state - 当前状态。
 * @returns 进度文本；没有时是空串。
 */
function progressText(state: TuiState): string {
  if (state.step === 0) return ''
  return `step ${state.step}`
}

/**
 * 渲染常驻能力行：正在生效的激活、仍活着的 preview 租约与结算条数。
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
  return {
    text: clampLine(`cap  ${active}  ·  ${preview}${settled}  ·  /cap`, cols),
    tone: 'cyan',
  }
}

/**
 * 渲染 footer：运行状态 + 步数进度 + 按键提示 + 滚动位置。
 * @param state - 当前状态。
 * @param cols - 目标列数。
 * @returns 一行。
 */
function footerLine(state: TuiState, cols: number): Line {
  const status = state.busy ? 'working…' : 'ready'
  // 滚动位置比按键提示更重要，放在前面，窄终端截断时先丢提示。
  const scrolled = state.follow ? '' : `scrolled ↑${state.scroll} · `
  const progress = progressText(state)
  const hints = state.approval !== undefined
    ? 'y allow · n/Enter deny'
    : 'Enter send · PgUp/PgDn scroll · Ctrl-C cancel/quit · q quit'
  return {
    text: clampLine(`${status}  ·  ${scrolled}${progress === '' ? '' : `${progress}  ·  `}${hints}`, cols),
    tone: 'dim',
  }
}

/**
 * 渲染整帧。
 *
 * 布局自上而下：header、能力行（接了 host 时）、分隔线、对话区、审批行、输入行、
 * footer（运行状态、步数进度、按键提示）。对话区按
 * `follow`/`scroll` 取窗口，短帧用空行补足，保证返回值正好 `rows` 行、每行
 * 正好 `cols` 个码点（含 ANSI 时可见宽度不变）。
 * @param state - 要渲染的状态。
 * @param size - 终端尺寸；`cols`/`rows` 非法时回落到 80×24 的下限。
 * @returns 多行文本，不含结尾换行。
 */
export function renderFrame(state: TuiState, size: FrameSize): string {
  const cols = Math.max(20, Math.trunc(size.cols) || 80)
  const rows = Math.max(4, Math.trunc(size.rows) || 24)
  const color = size.color !== false

  const header: Line = {
    text: clampLine(
      `new-harness tui  session ${state.sessionId}  ${state.provider}/${state.model}`
        + `${state.mode === undefined ? '' : `  mode ${state.mode}`}`,
      cols,
    ),
    tone: 'bold',
  }
  // 接了 capability host 时，header 多一行常驻能力事实；没接时整行省略。
  const headers: Line[] = state.capability === undefined
    ? [header]
    : [header, capabilityLine(state.capability, cols)]
  const separator: Line = { text: '─'.repeat(cols), tone: 'dim' }

  const body: Line[] = []
  for (const entry of state.entries) body.push(...entryLines(entry, cols))
  if (body.length === 0) {
    body.push({ text: clampLine('(no messages yet — type a message and press Enter)', cols), tone: 'dim' })
  }

  const approval = state.approval === undefined ? [] : approvalLines(state.approval.command, cols)
  const input = inputLines(state.input, cols)
  const footer = footerLine(state, cols)
  const chrome = headers.length + 1 + approval.length + input.length + 1
  const bodyRows = Math.max(1, rows - chrome)

  const maxScroll = Math.max(0, body.length - bodyRows)
  const hidden = state.follow ? 0 : Math.min(Math.max(0, state.scroll), maxScroll)
  const start = Math.max(0, body.length - bodyRows - hidden)
  const visible = body.slice(start, start + bodyRows)
  while (visible.length < bodyRows) visible.push({ text: '', tone: 'default' })

  const lines = [...headers, separator, ...visible, ...approval, ...input, footer]
  return lines
    .slice(0, rows)
    .map((line) => paint(line, cols, color))
    .join('\n')
}
