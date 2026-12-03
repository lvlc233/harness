/**
 * 终端 I/O：进入/离开 alternate screen 与 raw mode、读按键、监听尺寸。
 *
 * `Terminal` 是唯一的扩展点：真实实现走 `process.stdin`/`process.stdout`，
 * 测试用 {@link FakeTerminal}（把写出的内容收进数组、直接注入按键）。渲染与
 * 状态机都不依赖真实 TTY，缺 raw mode 时由 {@link RealTerminal.enter} 明确报错，
 * 不会静默挂死。
 *
 * @module @new-harness/tui/terminal
 */

import type { KeyPress } from './app.ts'

/** 终端尺寸（列 × 行）。 */
export interface TerminalSize {
  /** 列数。 */
  readonly cols: number
  /** 行数。 */
  readonly rows: number
}

/** 终端抽象；`enter`/`exit` 成对调用，`exit` 必须能重复且无副作用。 */
export interface Terminal {
  /**
   * 当前尺寸。
   * @returns 列数与行数；拿不到时由实现回落到 80×24。
   */
  size(): TerminalSize
  /**
   * 写一帧内容（已含 ANSI 样式）。光标归位由实现负责，调用方只给纯帧。
   * @param text - 要写出的帧。
   */
  write(text: string): void
  /**
   * 进入全屏交互模式：alternate screen、隐藏光标、raw mode。
   */
  enter(): void
  /**
   * 恢复终端：显示光标、离开 alternate screen、关闭 raw mode；未进入时是空操作。
   */
  exit(): void
  /**
   * 订阅按键。
   * @param callback - 每解析出一个按键调用一次。
   * @returns 取消订阅。
   */
  onKey(callback: (key: KeyPress) => void): () => void
  /**
   * 订阅尺寸变化。
   * @param callback - 尺寸变化时调用。
   * @returns 取消订阅。
   */
  onResize(callback: (size: TerminalSize) => void): () => void
}

/** 进入全屏：alternate screen + 隐藏光标 + 清屏归位。 */
const ENTER_SCREEN = '\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H'

/** 恢复：显示光标 + 离开 alternate screen。 */
const LEAVE_SCREEN = '\x1b[?25h\x1b[?1049l'

/**
 * 把一段原始输入解析成按键序列。
 *
 * 认识 Enter、Backspace、Tab、Esc、Ctrl-C、Ctrl-D、方向键与 PgUp/PgDn；CSI 的
 * 其它终止序列整段吞掉（不把 `[`、`~` 当输入正文）。未知控制字符忽略。
 * @param raw - 一次 `data` 事件的原始文本。
 * @returns 解析出的按键，按出现顺序。
 */
export function parseKeys(raw: string): KeyPress[] {
  const keys: KeyPress[] = []
  const chars = [...raw]
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index]
    if (char === undefined) break
    if (char === '\x1b') {
      if (chars[index + 1] === '[') {
        let cursor = index + 2
        let params = ''
        while (cursor < chars.length && /[0-9;]/.test(chars[cursor] ?? '')) {
          params += chars[cursor]
          cursor += 1
        }
        const final = chars[cursor]
        if (final !== undefined && /[A-Za-z~]/.test(final)) {
          const key = csiKey(params, final)
          if (key !== undefined) keys.push(key)
          index = cursor
          continue
        }
      }
      keys.push({ name: 'escape' })
      continue
    }
    if (char === '\r' || char === '\n') keys.push({ name: 'enter' })
    else if (char === '\x7f' || char === '\b') keys.push({ name: 'backspace' })
    else if (char === '\t') keys.push({ name: 'tab' })
    else if (char === '\x03') keys.push({ name: 'ctrl-c' })
    else if (char === '\x04') keys.push({ name: 'ctrl-d' })
    else if (char >= ' ') keys.push({ name: 'char', text: char })
  }
  return keys
}

/**
 * 把一条 CSI 序列映射成按键。
 * @param params - `ESC [` 与终止字符之间的参数（数字与分号）。
 * @param final - 终止字符。
 * @returns 认识的按键；Home/End/Delete 等未用到时返回 undefined。
 */
function csiKey(params: string, final: string): KeyPress | undefined {
  if (final === 'A') return { name: 'up' }
  if (final === 'B') return { name: 'down' }
  if (final === 'C') return { name: 'right' }
  if (final === 'D') return { name: 'left' }
  if (final === '~' && params === '5') return { name: 'pageup' }
  if (final === '~' && params === '6') return { name: 'pagedown' }
  return undefined
}

/**
 * 找出一段输入末尾那段还没收完的 CSI 序列。
 *
 * 终端的 `data` 事件可能把一条方向键序列拆成两批（`ESC` / `[A`）。这里只把已
 * 经出现 `ESC [` 的残缺尾巴留给下一批；裸 `ESC` 当作 Esc 键立即派发，否则按
 * Esc 也要等一个计时器。返回 -1 表示没有残缺尾巴。
 * @param text - 本次要解析的文本。
 * @returns 残缺尾巴的起始下标；完整时返回 -1。
 */
function trailingCsiStart(text: string): number {
  const chars = [...text]
  let start = -1
  for (const [index, char] of chars.entries()) {
    if (char === '\x1b' && chars[index + 1] === '[') start = index
  }
  if (start < 0) return -1
  let cursor = start + 2
  while (cursor < chars.length && /[0-9;]/.test(chars[cursor] ?? '')) cursor += 1
  return cursor >= chars.length ? start : -1
}

/** 真实终端：stdin raw mode + stdout 全屏。 */
export class RealTerminal implements Terminal {
  readonly #input: typeof process.stdin
  readonly #output: typeof process.stdout
  #entered = false
  #pending = ''

  /**
   * @param input - 按键来源；默认 `process.stdin`。
   * @param output - 帧输出；默认 `process.stdout`。
   */
  constructor(input: typeof process.stdin = process.stdin, output: typeof process.stdout = process.stdout) {
    this.#input = input
    this.#output = output
  }

  /**
   * @returns 当前终端尺寸；读不到时回落 80×24。
   */
  size(): TerminalSize {
    return {
      cols: this.#output.columns ?? 80,
      rows: this.#output.rows ?? 24,
    }
  }

  /**
   * 写一帧到终端左上角；调用方给的是纯帧，光标归位由这里加 CSI。
   *
   * raw mode 通常关掉了输出后处理（OPOST），`\n` 只下移不回车，所以这里把帧的
   * 换行改写成 `\r\n`，否则整屏会斜着排。
   * @param text - 要写出的帧（已含样式）。
   */
  write(text: string): void {
    this.#output.write(`\x1b[H${text.replace(/\n/g, '\r\n')}`)
  }

  /**
   * 进入全屏交互模式；stdin 或 stdout 不是 TTY、或平台不支持 raw mode 时抛出
   * 明确错误，并把已经写出的全屏转义恢复掉。
   */
  enter(): void {
    if (this.#entered) return
    const input = this.#input
    if (input.isTTY !== true || this.#output.isTTY !== true || typeof input.setRawMode !== 'function') {
      throw new Error('raw mode is unavailable: stdin and stdout must both be an interactive TTY')
    }
    this.#output.write(ENTER_SCREEN)
    try {
      input.setRawMode(true)
      input.setEncoding('utf8')
      input.resume()
    } catch (error) {
      this.#output.write(LEAVE_SCREEN)
      throw error
    }
    this.#entered = true
  }

  /**
   * 恢复终端；重复调用与未进入时都是空操作。
   */
  exit(): void {
    if (!this.#entered) return
    this.#entered = false
    this.#pending = ''
    try {
      this.#input.setRawMode(false)
    } catch {
      // 终端已经关闭（例如管道断开）时没有可恢复的状态。
    }
    this.#input.pause()
    this.#output.write(LEAVE_SCREEN)
  }

  /**
   * @param callback - 每解析出一个按键调用一次。
   * @returns 取消订阅。
   */
  onKey(callback: (key: KeyPress) => void): () => void {
    const listener = (chunk: string | Buffer): void => {
      const text = this.#pending + chunk.toString()
      const boundary = trailingCsiStart(text)
      const complete = boundary < 0 ? text : text.slice(0, boundary)
      this.#pending = boundary < 0 ? '' : text.slice(boundary)
      for (const key of parseKeys(complete)) callback(key)
    }
    this.#input.on('data', listener)
    return () => {
      this.#input.off('data', listener)
    }
  }

  /**
   * @param callback - 尺寸变化时调用。
   * @returns 取消订阅。
   */
  onResize(callback: (size: TerminalSize) => void): () => void {
    const listener = (): void => callback(this.size())
    this.#output.on('resize', listener)
    return () => {
      this.#output.off('resize', listener)
    }
  }
}

/** 测试用终端：记录写出的内容，按键与尺寸由测试直接注入。 */
export class FakeTerminal implements Terminal {
  /** 每次 `write()` 的内容，按顺序。 */
  readonly written: string[] = []
  /** `enter()` 被调用的次数。 */
  enterCalls = 0
  /** `exit()` 被调用的次数。 */
  exitCalls = 0
  #size: TerminalSize
  readonly #keyHandlers = new Set<(key: KeyPress) => void>()
  readonly #resizeHandlers = new Set<(size: TerminalSize) => void>()

  /**
   * @param size - 初始尺寸；默认 80×24。
   */
  constructor(size: TerminalSize = { cols: 80, rows: 24 }) {
    this.#size = size
  }

  /**
   * @returns 当前尺寸。
   */
  size(): TerminalSize {
    return this.#size
  }

  /**
   * 记录一帧（不模拟光标归位，测试只关心帧内容）。
   * @param text - 写出的帧。
   */
  write(text: string): void {
    this.written.push(text)
  }

  /** 记录一次进入。 */
  enter(): void {
    this.enterCalls += 1
  }

  /** 记录一次恢复。 */
  exit(): void {
    this.exitCalls += 1
  }

  /**
   * @param callback - 按键回调。
   * @returns 取消订阅。
   */
  onKey(callback: (key: KeyPress) => void): () => void {
    this.#keyHandlers.add(callback)
    return () => {
      this.#keyHandlers.delete(callback)
    }
  }

  /**
   * @param callback - 尺寸回调。
   * @returns 取消订阅。
   */
  onResize(callback: (size: TerminalSize) => void): () => void {
    this.#resizeHandlers.add(callback)
    return () => {
      this.#resizeHandlers.delete(callback)
    }
  }

  /**
   * 注入一次按键。
   * @param key - 归一化后的按键。
   */
  press(key: KeyPress): void {
    for (const handler of [...this.#keyHandlers]) handler(key)
  }

  /**
   * 注入一段原始输入，按 {@link parseKeys} 逐个发送。
   * @param raw - 例如 `'hi'`、`'\r'`。
   */
  type(raw: string): void {
    for (const key of parseKeys(raw)) this.press(key)
  }

  /**
   * 触发一次尺寸变化。
   * @param size - 新尺寸。
   */
  resize(size: TerminalSize): void {
    this.#size = size
    for (const handler of [...this.#resizeHandlers]) handler(size)
  }

  /**
   * 迄今写出的全部内容拼在一起；断言帧内容用。
   * @returns 拼接后的文本。
   */
  text(): string {
    return this.written.join('')
  }

  /**
   * 最近一帧（去掉光标归位前缀）。
   * @returns 最后一帧文本。
   */
  lastFrame(): string {
    return (this.written.at(-1) ?? '').replace(/^\x1b\[H/, '')
  }
}
