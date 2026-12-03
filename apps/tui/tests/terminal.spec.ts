/**
 * 终端层契约：按键解析、raw-mode 非 TTY 报错、帧写出时的换行/光标处理。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeTerminal, parseKeys, RealTerminal } from '../src/terminal.ts'

/**
 * 造一个只记录写出的 stdout 假件。
 * @returns 记录数组与假 stdout。
 */
function fakeOutput(isTTY = true): { chunks: string[]; output: typeof process.stdout } {
  const chunks: string[] = []
  const output = {
    isTTY,
    columns: 80,
    rows: 24,
    write: (text: string): boolean => {
      chunks.push(text)
      return true
    },
  } as unknown as typeof process.stdout
  return { chunks, output }
}

test('parseKeys：方向键、PgUp/PgDn、控制键与可打印字符', () => {
  assert.deepEqual(parseKeys('a\r'), [{ name: 'char', text: 'a' }, { name: 'enter' }])
  assert.deepEqual(parseKeys('\x7f'), [{ name: 'backspace' }])
  assert.deepEqual(parseKeys('\x1b'), [{ name: 'escape' }])
  assert.deepEqual(parseKeys('\x03'), [{ name: 'ctrl-c' }])
  assert.deepEqual(parseKeys('\x1b[A\x1b[B'), [{ name: 'up' }, { name: 'down' }])
  assert.deepEqual(parseKeys('\x1b[5~\x1b[6~'), [{ name: 'pageup' }, { name: 'pagedown' }])
  // 未知 CSI 整段吞掉，不把 '[' 或 '~' 当成输入。
  assert.deepEqual(parseKeys('\x1b[2~'), [])
  // 多字节字符按码点走。
  assert.deepEqual(parseKeys('好'), [{ name: 'char', text: '好' }])
})

test('RealTerminal.enter：非 TTY 明确报错，不写全屏转义', () => {
  const { chunks, output } = fakeOutput(false)
  const input = { isTTY: false } as unknown as typeof process.stdin
  const terminal = new RealTerminal(input, output)
  assert.throws(() => terminal.enter(), /raw mode is unavailable/)
  assert.deepEqual(chunks, [])
})

test('RealTerminal.write：回到左上角并把换行改写成 CRLF', () => {
  const { chunks, output } = fakeOutput()
  const input = { isTTY: true } as unknown as typeof process.stdin
  const terminal = new RealTerminal(input, output)
  terminal.write('one\ntwo')
  assert.equal(chunks.join(''), `\x1b[Hone\r\ntwo`)
})

test('exit 未进入时是空操作，重复调用只恢复一次', () => {
  const { chunks, output } = fakeOutput()
  const input = {
    isTTY: true,
    setRawMode: (): void => {},
    setEncoding: (): void => {},
    resume: (): void => {},
    pause: (): void => {},
  } as unknown as typeof process.stdin
  const terminal = new RealTerminal(input, output)
  terminal.exit()
  assert.equal(chunks.length, 0)
  terminal.enter()
  terminal.exit()
  terminal.exit()
  const restored = chunks.filter((chunk) => chunk.includes('\x1b[?1049l'))
  assert.equal(restored.length, 1)
})

test('FakeTerminal：记录帧、注入按键与尺寸', () => {
  const terminal = new FakeTerminal({ cols: 40, rows: 12 })
  const keys: string[] = []
  const sizes: string[] = []
  const offKey = terminal.onKey((key) => {
    keys.push(`${key.name}${key.text ?? ''}`)
  })
  const offResize = terminal.onResize((size) => {
    sizes.push(`${size.cols}x${size.rows}`)
  })
  terminal.type('hi\r')
  terminal.resize({ cols: 100, rows: 30 })
  terminal.write('frame')
  offKey()
  offResize()
  terminal.type('x')
  assert.deepEqual(keys, ['charh', 'chari', 'enter'])
  assert.deepEqual(sizes, ['100x30'])
  assert.deepEqual(terminal.written, ['frame'])
  assert.equal(terminal.size().cols, 100)
  assert.equal(terminal.lastFrame(), 'frame')
})
