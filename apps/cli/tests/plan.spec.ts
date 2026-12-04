/**
 * CLI `/plan` 命令解析的契约测试：REPL 与测试共用同一个纯函数，命令本身绝不
 * 作为消息发给模型。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parsePlanCommand } from '../src/plan.ts'

test('1) /plan 与 /plan off 映射成进入与退出', () => {
  assert.deepEqual(parsePlanCommand('/plan'), { kind: 'on' })
  assert.deepEqual(parsePlanCommand('  /plan  '), { kind: 'on' })
  assert.deepEqual(parsePlanCommand('/plan off'), { kind: 'off' })
  assert.deepEqual(parsePlanCommand('/plan   off   '), { kind: 'off' })
})

test('2) /plan <message> 保留去掉首尾空白的正文', () => {
  assert.deepEqual(parsePlanCommand('/plan 写一个迁移计划'), { kind: 'message', message: '写一个迁移计划' })
  assert.deepEqual(
    parsePlanCommand('/plan   先看 README，再给计划  '),
    { kind: 'message', message: '先看 README，再给计划' },
  )
  // 只有恰好是 off 才算退出；off 后面还有字时整段是消息。
  assert.deepEqual(parsePlanCommand('/plan off extra'), { kind: 'message', message: 'off extra' })
})

test('3) 其它输入不当作 /plan 命令', () => {
  assert.equal(parsePlanCommand('/planning'), undefined)
  assert.equal(parsePlanCommand('/planfoo 内容'), undefined)
  assert.equal(parsePlanCommand('/review'), undefined)
  assert.equal(parsePlanCommand('写一个计划'), undefined)
  assert.equal(parsePlanCommand(''), undefined)
  assert.equal(parsePlanCommand('/plan-off'), undefined)
})
