/**
 * 路由界面动作纯函数的契约测试：只喂 `route.ui`、注册表里的表面 id 与会话有无，
 * 断言打开哪张表面、这句话发不发、是否出确认条。
 *
 * 改动前的输入区在 `route.ui` 上先清空草稿再 return：投影发生了，这句话却被吞掉。
 * 下面每条非清空用例都断言 `send: true`，就是那条旧决策会失败的地方。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MODE_INFO_SURFACE_ID, decideUiIntent } from '../src/runtime/ui-intent.ts'

/** 注册表里的表面 id；与内建表面一致，另外带一个隐藏的破坏性确认页。 */
const SURFACES: readonly string[] = ['files', 'sessions', 'tasks', 'mode-info', 'settings', 'confirm-clear']

test('open-surface 已知表面：打开这张表面，这句话照常发送', () => {
  const decision = decideUiIntent({ kind: 'open-surface', surface: 'files' }, SURFACES, true)

  assert.deepEqual(decision, { open: 'files', newSession: false, send: true, confirmClear: false })
  assert.equal(decision.send, true, '界面动作不替代这句话')
})

test('open-surface 未知表面：不打开，但要把缺的表面显示给用户，消息仍然发送', () => {
  const decision = decideUiIntent({ kind: 'open-surface', surface: '拿不到的面板' }, SURFACES, true)

  assert.deepEqual(decision, {
    missingSurface: '拿不到的面板',
    newSession: false,
    send: true,
    confirmClear: false,
  })
  assert.equal(decision.open, undefined)
  assert.equal(decision.send, true, '找不到表面不影响这句话发出去')
})

test('inspect-mode：打开“当前方式”卡，这句话照常发送', () => {
  const decision = decideUiIntent({ kind: 'inspect-mode' }, SURFACES, true)

  assert.equal(decision.open, MODE_INFO_SURFACE_ID)
  assert.equal(decision.newSession, false)
  assert.equal(decision.send, true, '界面动作不替代这句话')
  assert.equal(decision.confirmClear, false)
})

test('new-session：先换新会话，这句话发进新会话', () => {
  const decision = decideUiIntent({ kind: 'new-session' }, SURFACES, true)

  assert.deepEqual(decision, { newSession: true, send: true, confirmClear: false })
  assert.equal(decision.send, true, '界面动作不替代这句话')
})

test('new-session 且没有会话：现成的就是新会话，不换会话、直接发', () => {
  const decision = decideUiIntent({ kind: 'new-session' }, SURFACES, false)

  assert.deepEqual(decision, { newSession: false, send: true, confirmClear: false })
})

test('clear-sessions：只出确认条，不发消息，也不动草稿', () => {
  const decision = decideUiIntent({ kind: 'clear-sessions' }, SURFACES, true)

  assert.deepEqual(decision, { newSession: false, send: false, confirmClear: true })
  assert.equal(decision.open, undefined)
})
