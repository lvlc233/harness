/**
 * base 按 profile 组装的契约测试：bundle 选择、compose 的 disabled 与 insert。
 *
 * 这些用例走真实的动态 import（bundle 名是 workspace 包名），不注入加载器——
 * 注入路径由 profile 包的 `compose.spec.ts` 覆盖。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadProfile } from '@new-harness/profile'
import type { ResolvedProfile } from '@new-harness/profile'
import { createHarness } from '../src/index.ts'
import type { ProviderFactory } from '@new-harness/llm'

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
  const cwd = await mkdtemp(join(tmpdir(), 'harness-base-profile-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-base-profile-home-'))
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

test('40) 只装 core bundle 时没有文件工具，但一轮对话仍能完成', async () => {
  const { cwd, home, profile } = await dirs()
  const harness = await createHarness({
    cwd,
    home,
    llmFactory: say('hello'),
    profile: withProfile(profile, { bundles: ['@new-harness/bundle-core'] }),
  })
  const names = harness.ctx.tools.schemas().map((tool) => tool.name)
  assert.ok(!names.includes('read_file'), `tools bundle 未装，不该有 read_file: ${names.join(',')}`)
  assert.deepEqual(harness.composeWarnings, [])
  harness.agent.send({ content: 'hi' })
  await harness.agent.whenIdle()
  assert.deepEqual(harness.record.deriveMessages(), [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
  ])
  await harness.dispose()
})

test('41) 默认 bundles 下 compose 能删掉 web 与 subagents 行，未知 id 进 composeWarnings', async () => {
  const { cwd, home, profile } = await dirs()
  const baseline = await createHarness({ cwd, home, llmFactory: say('ok') })
  const baselineNames = baseline.ctx.tools.schemas().map((tool) => tool.name)
  assert.ok(baselineNames.includes('fetch_url'))
  assert.ok(baselineNames.includes('delegate'))
  await baseline.dispose()

  const harness = await createHarness({
    cwd,
    home,
    llmFactory: say('ok'),
    profile: withProfile(profile, {
      compose: [
        { id: 'web', disabled: true },
        { id: 'subagents', disabled: true },
        { id: 'no-such-row', disabled: true },
      ],
    }),
  })
  const names = harness.ctx.tools.schemas().map((tool) => tool.name)
  assert.ok(!names.includes('fetch_url'), `web 行已 disabled: ${names.join(',')}`)
  assert.ok(!names.includes('delegate'), `subagents 行已 disabled: ${names.join(',')}`)
  assert.ok(names.includes('read_file'))
  assert.ok(harness.composeWarnings.some((warning) => warning.includes('unknown row "no-such-row"')))
  await harness.dispose()
})

test('42) compose insert.before 把 todo 行挪到 tool-fs 之前，默认顺序不变', async () => {
  const { cwd, home, profile } = await dirs()
  const baseline = await createHarness({ cwd, home, llmFactory: say('ok') })
  const baselineNames = baseline.ctx.tools.schemas().map((tool) => tool.name)
  assert.ok(
    baselineNames.indexOf('read_file') < baselineNames.indexOf('todo_write'),
    `默认顺序应是 tool-fs 在 todo 之前: ${baselineNames.join(',')}`,
  )
  await baseline.dispose()

  const harness = await createHarness({
    cwd,
    home,
    llmFactory: say('ok'),
    profile: withProfile(profile, { compose: [{ id: 'todo', insert: { before: 'tool-fs' } }] }),
  })
  const names = harness.ctx.tools.schemas().map((tool) => tool.name)
  assert.ok(
    names.indexOf('todo_write') < names.indexOf('read_file'),
    `insert.before 应把 todo 提前: ${names.join(',')}`,
  )
  assert.deepEqual(harness.composeWarnings, [])
  await harness.dispose()
})

test('43) profile 目录里装的 bundle 会被 base 解析并挂载', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-base-profile-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-base-profile-home-'))
  const profileDir = join(home, 'profiles', 'demo')
  const bundleDir = join(profileDir, 'node_modules', '@fixture', 'bundle-demo')
  await mkdir(bundleDir, { recursive: true })
  await writeFile(join(profileDir, 'profile.json'), JSON.stringify({
    name: 'demo',
    bundles: ['@new-harness/bundle-core', '@fixture/bundle-demo'],
  }, null, 2), 'utf8')
  await writeFile(join(bundleDir, 'package.json'), JSON.stringify({
    name: '@fixture/bundle-demo',
    version: '0.1.0',
    type: 'module',
    main: 'index.js',
    engines: { newHarness: '>=0.1.0' },
  }, null, 2), 'utf8')
  await writeFile(join(bundleDir, 'index.js'), [
    'export const profileBundle = {',
    "  rows: [{ id: 'demo-marker', mount(ctx) { ctx.provide('demoMarker', 'mounted') } }],",
    '}',
    '',
  ].join('\n'), 'utf8')

  const profile = await loadProfile(home, 'demo')
  const harness = await createHarness({ cwd, home, llmFactory: say('ok'), profile })
  try {
    assert.ok(!harness.ctx.tools.schemas().some((tool) => tool.name === 'read_file'))
    assert.equal(harness.ctx.get('demoMarker'), 'mounted')
    harness.agent.send({ content: 'hi' })
    await harness.agent.whenIdle()
    assert.equal(harness.record.deriveMessages().at(-1)?.content, 'ok')
  } finally {
    await harness.dispose()
  }
})

test('44) home 是 profile 的数据根时，安装的 bundle 仍从 profile 目录解析', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-base-profile-cwd-'))
  const baseHome = await mkdtemp(join(tmpdir(), 'harness-base-profile-home-'))
  const profileDir = join(baseHome, 'profiles', 'demo-home')
  const bundleDir = join(profileDir, 'node_modules', '@fixture', 'bundle-demo-home')
  await mkdir(bundleDir, { recursive: true })
  await writeFile(join(profileDir, 'profile.json'), JSON.stringify({
    name: 'demo-home',
    bundles: ['@new-harness/bundle-core', '@new-harness/bundle-tools', '@fixture/bundle-demo-home'],
  }, null, 2), 'utf8')
  await writeFile(join(bundleDir, 'package.json'), JSON.stringify({
    name: '@fixture/bundle-demo-home',
    version: '0.1.0',
    type: 'module',
    main: 'index.js',
    engines: { newHarness: '>=0.1.0' },
  }, null, 2), 'utf8')
  await writeFile(join(bundleDir, 'index.js'), [
    'export const profileBundle = {',
    "  rows: [{ id: 'data-home-marker', mount(ctx) { ctx.provide('dataHomeMarker', 'mounted') } }],",
    '}',
    '',
  ].join('\n'), 'utf8')

  const profile = await loadProfile(baseHome, 'demo-home')
  assert.equal(profile.dir, profileDir)
  // 非默认 profile 的 data home 就是 profile 目录；bundle 仍要从那里解析。
  const harness = await createHarness({ cwd, home: profileDir, llmFactory: say('ok'), profile })
  try {
    assert.equal(harness.ctx.get('dataHomeMarker'), 'mounted')
    assert.ok(harness.ctx.tools.schemas().some((tool) => tool.name === 'read_file'))
    harness.agent.send({ content: 'hi' })
    await harness.agent.whenIdle()
    assert.equal(harness.record.deriveMessages().at(-1)?.content, 'ok')
  } finally {
    await harness.dispose()
  }
})