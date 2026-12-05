/**
 * 组装选项唯一合成点的契约测试：`resolveHarnessOptions()` 的三层顺序、
 * preset 与 route 的边界、以及 `assembleHarnessOptions()` 对 `{ profile }` 的补齐。
 *
 * 这里只测纯函数，不建 harness：入口一致性在
 * `apps/cli/tests/entry-consistency.spec.ts`。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BASE_ROWS, resolveRows } from '@new-harness/profile'
import type { ResolvedProfile } from '@new-harness/profile'
import { assembleHarnessOptions, resolveHarnessOptions } from '../src/index.ts'

/**
 * 造一个改过 route / retries / sandbox 的 profile。
 * @returns 解析后的 profile。
 */
function demoProfile(): ResolvedProfile {
  return {
    name: 'demo',
    entry: 'chat',
    dir: '/tmp/home/profiles/demo',
    bundles: [],
    compose: [],
    rowOverrides: [],
    rows: resolveRows(BASE_ROWS, [
      { id: 'route', config: { provider: 'anthropic', model: 'claude-x', temperature: 0.3, maxTokens: 1024 } },
      { id: 'retries', config: { retries: 2 } },
      { id: 'sandbox', config: { kind: 'local' } },
    ]).rows,
    warnings: [],
  }
}

test('1) 没有 profile / settings / 显式输入时得到空选项，createHarness 缺省不变', () => {
  assert.deepEqual(resolveHarnessOptions(), {})
  assert.deepEqual(resolveHarnessOptions({ explicit: {} }), {})
})

test('2) profile 行是底层：route / generation / retries / sandbox 都从 rows 来', () => {
  const options = resolveHarnessOptions({ profile: demoProfile() })
  assert.deepEqual(options.route, { provider: 'anthropic', model: 'claude-x' })
  assert.deepEqual(options.generation, { temperature: 0.3, maxTokens: 1024 })
  assert.equal(options.retries, 2)
  assert.equal(options.sandbox, true)
  assert.equal(options.profile?.name, 'demo')
})

test('3) settings 压过 profile：provider / model / preset / cwd', () => {
  const options = resolveHarnessOptions({
    profile: demoProfile(),
    settings: { provider: 'openai', model: 'gpt-y', preset: 'review', cwd: '/settings/cwd' },
  })
  assert.deepEqual(options.route, { provider: 'openai', model: 'gpt-y' })
  assert.equal(options.preset, 'review')
  assert.equal(options.cwd, '/settings/cwd')
})

test('4) 显式输入压过 settings 与 profile：route / generation 逐字段 / retries / sandbox / cwd', () => {
  const options = resolveHarnessOptions({
    profile: demoProfile(),
    settings: { provider: 'openai', model: 'gpt-y', cwd: '/settings/cwd' },
    explicit: {
      provider: 'deepseek',
      reasoningEffort: 'high',
      maxTokens: 2048,
      retries: 5,
      sandbox: 'windows-low',
      cwd: '/flag/cwd',
    },
  })
  // provider 显式、model 回落 settings，再回落 profile。
  assert.deepEqual(options.route, { provider: 'deepseek', model: 'gpt-y' })
  // 只给 maxTokens 时，温度仍来自 profile route 行。
  assert.deepEqual(options.generation, { reasoningEffort: 'high', maxTokens: 2048, temperature: 0.3 })
  assert.equal(options.retries, 5)
  assert.equal(options.sandbox, 'windows-low')
  assert.equal(options.cwd, '/flag/cwd')
})

test('5) preset 让 profile 的 route 行让位，显式 provider/model 仍压过 preset', () => {
  const suppressed = resolveHarnessOptions({ profile: demoProfile(), explicit: { preset: 'review' } })
  assert.equal(suppressed.route, undefined)
  assert.equal(suppressed.preset, 'review')

  const explicitRoute = resolveHarnessOptions({
    profile: demoProfile(),
    explicit: { preset: 'review', provider: 'deepseek', model: 'deepseek-chat' },
  })
  assert.deepEqual(explicitRoute.route, { provider: 'deepseek', model: 'deepseek-chat' })
})

test('6) 没有 settings 与 settings 为空对象等价（Web / SDK / headless 的语义）', () => {
  const profile = demoProfile()
  assert.deepEqual(
    resolveHarnessOptions({ profile }),
    resolveHarnessOptions({ profile, settings: {} }),
  )
})

test('7) 只读 / 遥测 / 会话字段按显式层透传', () => {
  const options = resolveHarnessOptions({
    profile: demoProfile(),
    explicit: {
      readOnlyTools: true,
      telemetry: true,
      title: 'demo title',
      sessionId: 's-1',
      resume: true,
      home: '/tmp/home',
    },
  })
  assert.equal(typeof options.guard, 'function')
  assert.equal(options.telemetry, true)
  assert.equal(options.title, 'demo title')
  assert.equal(options.sessionId, 's-1')
  assert.equal(options.resume, true)
  assert.equal(options.home, '/tmp/home')
})

test('8) assembleHarnessOptions：只有 { profile } 时补上能力开关与 route', () => {
  const options = assembleHarnessOptions({ profile: demoProfile(), home: '/tmp/home' })
  assert.deepEqual(options.route, { provider: 'anthropic', model: 'claude-x' })
  assert.equal(options.environment, true)
  assert.equal(options.memory, true)
  assert.equal(options.retries, 2)
  assert.equal(options.home, '/tmp/home')
})

test('9) assembleHarnessOptions 幂等，且保留 approve / ask 这类非优先级字段', () => {
  const approve = async (): Promise<boolean> => true
  const ask = async (): Promise<string> => 'answer'
  const once = assembleHarnessOptions({ profile: demoProfile(), approve, ask })
  const twice = assembleHarnessOptions(once)
  assert.deepEqual(twice, once)
  assert.equal(once.approve, approve)
  assert.equal(once.ask, ask)
})

test('10) assembleHarnessOptions 的显式字段仍然压过 profile 行', () => {
  const options = assembleHarnessOptions({
    profile: demoProfile(),
    retries: 0,
    sandbox: false,
    generation: { temperature: 1 },
  })
  assert.equal(options.retries, 0)
  assert.equal(options.sandbox, false)
  assert.deepEqual(options.generation, { temperature: 1, maxTokens: 1024 })
})
