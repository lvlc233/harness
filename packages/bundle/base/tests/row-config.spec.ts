/**
 * 行 `config` 生效的契约测试：`compose[].config` 改变挂载行为，缺字段回落到
 * `HarnessOptions`，完全不传 config 时与之前一致。
 *
 * 这些用例走真实 bundle（`composeHarness()` 动态加载 workspace 包），因为要验证
 * 的是“行真的读第三个参数”，而不是 `applyRows()` 的转发。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { loadProfile } from '@new-harness/profile'
import type { ResolvedProfile } from '@new-harness/profile'
import type { ProviderFactory } from '@new-harness/llm'
import { composeHarness, createHarness } from '../src/index.ts'

/** 每次调用固定回一段文本的 provider。 */
const say = (text: string): ProviderFactory => () => ({
  async *stream() {
    yield { type: 'text-delta', text }
    yield { type: 'done', finishReason: 'stop' }
  },
})

/**
 * 建一个临时 cwd 与 home，并读出默认 profile。
 * @returns 两个目录与默认 profile 内容。
 */
async function dirs() {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-row-config-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-row-config-home-'))
  return { cwd, home, profile: await loadProfile(home) }
}

/**
 * 复制默认 profile，只换要测的字段。
 * @param base - 默认 profile。
 * @param patch - 要覆盖的字段。
 * @returns 新的 profile。
 */
function withProfile(base: ResolvedProfile, patch: Partial<ResolvedProfile>): ResolvedProfile {
  return { ...base, ...patch }
}

test('1) compose 的 sandbox config 关掉 sandbox provider', async () => {
  const { cwd, home, profile } = await dirs()
  const baseline = await createHarness({ cwd, home, llmFactory: say('ok') })
  assert.notEqual(baseline.ctx.get('sandbox'), undefined, '默认应挂 sandbox provider')
  await baseline.dispose()

  const harness = await createHarness({
    cwd,
    home,
    llmFactory: say('ok'),
    profile: withProfile(profile, { compose: [{ id: 'sandbox', config: { enabled: false } }] }),
  })
  try {
    assert.equal(harness.ctx.get('sandbox'), undefined)
    assert.deepEqual(harness.composeWarnings, [])
  } finally {
    await harness.dispose()
  }
})

test('2) compose 的 compaction config 交给压缩服务；旧键在挂载期拒绝', async () => {
  const { cwd, home, profile } = await dirs()
  const ctx = new Context()
  const composed = await composeHarness(ctx, {
    cwd,
    home,
    llmFactory: say('ok'),
    profile: withProfile(profile, {
      compose: [{ id: 'compaction', config: { historyBudgetTokens: 1000, auto: false } }],
    }),
  })
  try {
    // 行把 config 原样交给 `new Compaction()`：有效配置挂上服务，坏配置由服务的
    // 挂载期校验当场失败，不会留到第一次压缩才报。
    assert.notEqual(ctx.get('compaction'), undefined)
    assert.deepEqual(composed.composeWarnings, [])
  } finally {
    await ctx.fiber.dispose()
  }

  const badCtx = new Context()
  await assert.rejects(
    () => composeHarness(badCtx, {
      cwd,
      home,
      llmFactory: say('ok'),
      profile: withProfile(profile, {
        compose: [{ id: 'compaction', config: { strategy: 'summary' } }],
      }),
    }),
    /unknown key "strategy"/,
  )
  await badCtx.fiber.dispose()
})

test('3) 布尔行的 config 关掉对应能力，sessionRows 也吃 config', async () => {
  const { cwd, home, profile } = await dirs()
  const harness = await createHarness({
    cwd,
    home,
    llmFactory: say('ok'),
    profile: withProfile(profile, {
      compose: [
        { id: 'memory', config: { enabled: false } },
        { id: 'goal', config: { enabled: false } },
      ],
    }),
  })
  try {
    const names = harness.ctx.tools.schemas().map((tool) => tool.name)
    assert.ok(!names.includes('memory_add'), `memory 行已 disabled: ${names.join(',')}`)
    assert.ok(!names.includes('goal_set'), `goal 行已 disabled: ${names.join(',')}`)
    assert.ok(names.includes('read_file'))
  } finally {
    await harness.dispose()
  }
})

test('4) config 缺字段时回落到 HarnessOptions；写了的字段优先', async () => {
  const { cwd, home, profile } = await dirs()
  const compose = [{ id: 'memory', config: { unrelated: true } }]

  // 空 config 不改变选项缺省：memory: false 仍然不挂工具。
  const fromOptions = await createHarness({
    cwd,
    home,
    llmFactory: say('ok'),
    memory: false,
    profile: withProfile(profile, { compose }),
  })
  try {
    const names = fromOptions.ctx.tools.schemas().map((tool) => tool.name)
    assert.ok(!names.includes('memory_add'), `options.memory=false 应生效: ${names.join(',')}`)
  } finally {
    await fromOptions.dispose()
  }

  // 行 config 里显式写了 enabled，就压过选项。
  const fromConfig = await createHarness({
    cwd,
    home,
    llmFactory: say('ok'),
    memory: false,
    profile: withProfile(profile, { compose: [{ id: 'memory', config: { enabled: true } }] }),
  })
  try {
    const names = fromConfig.ctx.tools.schemas().map((tool) => tool.name)
    assert.ok(names.includes('memory_add'), `config.enabled=true 应压过选项: ${names.join(',')}`)
  } finally {
    await fromConfig.dispose()
  }
})

test('5) 不传行 config 时挂载结果与默认完全一致', async () => {
  const { cwd, home, profile } = await dirs()
  const baseline = await createHarness({ cwd, home, llmFactory: say('ok') })
  const withoutConfig = await createHarness({
    cwd,
    home,
    llmFactory: say('ok'),
    profile: withProfile(profile, { compose: [] }),
  })
  try {
    assert.deepEqual(
      withoutConfig.ctx.tools.schemas().map((tool) => tool.name),
      baseline.ctx.tools.schemas().map((tool) => tool.name),
    )
  } finally {
    await withoutConfig.dispose()
    await baseline.dispose()
  }
})
