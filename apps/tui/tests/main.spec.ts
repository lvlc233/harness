/**
 * 入口契约：选项解析、非 TTY 判定与 harness 选项优先级。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ResolvedProfile } from '@new-harness/profile'
import type { Settings } from '@new-harness/settings'
import { harnessOptions, nonTtyMessage, parseArgs } from '../src/main.ts'

/** 空 profile：只有名字与入口，行由各测试自己给。 */
function profileWith(rows: ResolvedProfile['rows']): ResolvedProfile {
  return Object.freeze({
    name: 'default',
    entry: 'chat',
    bundles: Object.freeze([]),
    compose: Object.freeze([]),
    rows,
    warnings: Object.freeze([]),
  })
}

test('parseArgs：最小选项集与布尔开关', () => {
  const args = parseArgs([
    '--home', './.harness',
    '--cwd', './project',
    '--profile', 'coder',
    '--session', 'sess-1',
    '--resume',
    '--yes',
  ])
  assert.deepEqual(args, {
    home: './.harness',
    cwd: './project',
    profile: 'coder',
    session: 'sess-1',
    resume: true,
    yes: true,
    help: false,
  })
  assert.equal(parseArgs(['--help']).help, true)
  assert.equal(parseArgs(['-h']).help, true)
  assert.equal(parseArgs(['--resume']).resume, true)
})

test('parseArgs：缺值、未知参数与把选项当值都直接报错', () => {
  assert.throws(() => parseArgs(['--home']), /missing value for --home/)
  assert.throws(() => parseArgs(['--home', '--yes']), /missing value for --home/)
  assert.throws(() => parseArgs(['--wat']), /unknown argument "--wat"/)
})

test('nonTtyMessage：两流都是 TTY 才放行，否则给出可操作的错误', () => {
  assert.equal(nonTtyMessage({ stdinTTY: true, stdoutTTY: true }), undefined)
  for (const probe of [
    { stdinTTY: undefined, stdoutTTY: true },
    { stdinTTY: true, stdoutTTY: undefined },
    { stdinTTY: false, stdoutTTY: false },
  ]) {
    const message = nonTtyMessage(probe)
    assert.ok(message !== undefined)
    assert.match(message, /requires an interactive terminal/)
    assert.match(message, /npm run chat/)
  }
})

test('harnessOptions：flag > settings > profile route > 缺省', () => {
  const profile = profileWith([
    { id: 'route', config: { provider: 'local', model: 'local-model' } },
  ])

  // profile route 生效；没有 cwd flag/settings 时不传 cwd。
  const fromProfile = harnessOptions(parseArgs([]), '/tmp/home', {}, profile)
  assert.deepEqual(fromProfile.route, { provider: 'local', model: 'local-model' })
  assert.equal(fromProfile.home, '/tmp/home')
  assert.equal(fromProfile.cwd, undefined)

  // settings 覆盖 profile route。
  const settings: Settings = { provider: 'deepseek', model: 'deepseek-reasoner' }
  assert.deepEqual(
    harnessOptions(parseArgs([]), '/tmp/home', settings, profile).route,
    { provider: 'deepseek', model: 'deepseek-reasoner' },
  )

  // 显式 --mode 进入选项，不改变 route 的逐层回落。
  const withMode = harnessOptions(parseArgs(['--mode', 'chat']), '/tmp/home', {}, profile)
  assert.equal(withMode.mode, 'chat')
  assert.deepEqual(withMode.route, { provider: 'local', model: 'local-model' })
  assert.equal(harnessOptions(parseArgs([]), '/tmp/home', {}, profile).mode, undefined)

  // cwd flag 覆盖 settings.cwd。
  const cwdSettings: Settings = { cwd: '/from/settings' }
  assert.equal(harnessOptions(parseArgs(['--cwd', '/from/flag']), '/tmp/home', cwdSettings, profile).cwd, '/from/flag')
  assert.equal(harnessOptions(parseArgs([]), '/tmp/home', cwdSettings, profile).cwd, '/from/settings')

  // 会话 flag 原样进入选项。
  const resumed = harnessOptions(parseArgs(['--session', 's-2', '--resume']), '/tmp/home', {}, profile)
  assert.equal(resumed.sessionId, 's-2')
  assert.equal(resumed.resume, true)
  assert.equal(harnessOptions(parseArgs([]), '/tmp/home', {}, profile).resume, undefined)
})
