/**
 * `rows[]` 进挂载通道的契约测试：行 `config` 压 CLI flag、`disabled` 真的删行、
 * `--dump-config` 能看见 `rows[]` 写的 config，以及默认 profile 的挂载行集合与顺序。
 *
 * 走真实 profile 文件与真实 bundle（`composeHarness()` 动态加载 workspace 包），
 * 验的是“清单里的 rows 与 compose 走到同一条挂载通道”，不是 `applyRows()` 转发。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from 'cordis'
import { dumpConfig, loadBundles, loadProfile, profileOverrides, resolveComposeRows } from '@new-harness/profile'
import type { ResolvedProfile } from '@new-harness/profile'
import type { ProviderFactory } from '@new-harness/llm'
import { createHarness } from '../src/index.ts'

/** 每次调用固定回一段文本的 provider。 */
const say = (text: string): ProviderFactory => () => ({
  async *stream() {
    yield { type: 'text-delta', text }
    yield { type: 'done', finishReason: 'stop' }
  },
})

/**
 * 建一个临时 cwd 与 home，写一份带 `rows` 的 profile 并解析它。
 * @param rows - 清单里的用户行。
 * @returns 工作目录、profile 数据根与解析结果。
 */
async function profileDirs(
  rows: readonly Readonly<Record<string, unknown>>[],
): Promise<{ readonly cwd: string; readonly dataHome: string; readonly profile: ResolvedProfile }> {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-rows-config-cwd-'))
  const baseHome = await mkdtemp(join(tmpdir(), 'harness-rows-config-home-'))
  const dir = join(baseHome, 'profiles', 'demo')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'profile.json'), JSON.stringify({ rows }), 'utf8')
  const profile = await loadProfile(baseHome, 'demo')
  return { cwd, dataHome: profile.dir ?? dir, profile }
}

/**
 * 取 `ctx` 里某个服务的构造器名；没挂时为 undefined。
 * @param ctx - harness 的 context。
 * @param name - 服务名。
 * @returns 构造器名。
 */
function providerName(ctx: Context, name: string): string | undefined {
  const service = ctx.get(name) as { constructor: { name: string } } | undefined
  return service?.constructor.name
}

test('1) rows 的 sandbox config 压过 --sandbox flag，subprocess 跟着同一个文件访问级别', async () => {
  const { cwd, dataHome, profile } = await profileDirs([{ id: 'sandbox', config: { enabled: false } }])
  const harness = await createHarness({
    cwd,
    home: dataHome,
    profile,
    sandbox: 'windows-low',
    llmFactory: say('ok'),
  })
  try {
    // 行 config 写了 enabled: false：不挂 sandbox provider。
    assert.equal(harness.ctx.get('sandbox'), undefined)
    // subprocess 行只读入口选项；它必须看到同一个生效访问级别，否则会起低完整性进程。
    assert.equal(providerName(harness.ctx, 'subprocess'), 'LocalSubprocessProvider')
  } finally {
    await harness.dispose()
  }
})

// windows-low provider 的构造器在非 Windows 上直接抛错，这条对照用例只在 Windows 跑。
test('2) 行没写 sandbox 字段时 flag 仍然生效', { skip: process.platform !== 'win32' }, async () => {
  const { cwd, dataHome, profile } = await profileDirs([{ id: 'sandbox', config: { deny: ['git '] } }])
  const harness = await createHarness({
    cwd,
    home: dataHome,
    profile,
    sandbox: 'windows-low',
    llmFactory: say('ok'),
  })
  try {
    assert.notEqual(harness.ctx.get('sandbox'), undefined)
    assert.equal(providerName(harness.ctx, 'subprocess'), 'WindowsLowSubprocessProvider')
  } finally {
    await harness.dispose()
  }
})

test('3) rows 的 disabled:true 真的删掉 bundle 行', async () => {
  const baseline = await profileDirs([])
  const base = await createHarness({
    cwd: baseline.cwd,
    home: baseline.dataHome,
    profile: baseline.profile,
    llmFactory: say('ok'),
  })
  try {
    assert.ok(base.ctx.tools.schemas().some((tool) => tool.name === 'memory_add'))
  } finally {
    await base.dispose()
  }

  const { cwd, dataHome, profile } = await profileDirs([{ id: 'memory', disabled: true }])
  const harness = await createHarness({ cwd, home: dataHome, profile, llmFactory: say('ok') })
  try {
    const names = harness.ctx.tools.schemas().map((tool) => tool.name)
    assert.ok(!names.includes('memory_add'), `memory 行已 disabled: ${names.join(',')}`)
    assert.ok(names.includes('read_file'))
  } finally {
    await harness.dispose()
  }
})

test('4) dump-config 打印 rows 写进挂载通道的 config', async () => {
  const { profile } = await profileDirs([{ id: 'sandbox', config: { enabled: false } }])
  const bundles = await loadBundles(profile.bundles, profile.dir === undefined ? {} : { baseDir: profile.dir })
  const composed = resolveComposeRows(bundles, profileOverrides(bundles, profile))
  const parsed = JSON.parse(dumpConfig(profile, composed)) as {
    rows: Array<{ id: string; config?: Readonly<Record<string, unknown>> }>
  }
  const sandbox = parsed.rows.find((entry) => entry.id === 'sandbox')
  assert.deepEqual(sandbox?.config, { enabled: false })
})

test('5) 默认 profile 的挂载行集合与顺序是契约', async () => {
  const { profile } = await profileDirs([])
  const bundles = await loadBundles(profile.bundles, profile.dir === undefined ? {} : { baseDir: profile.dir })
  const composed = resolveComposeRows(bundles, profileOverrides(bundles, profile))
  const parsed = JSON.parse(dumpConfig(profile, composed)) as {
    rows: Array<{ id: string }>
    sessionRows: string[]
  }
  // 顺序就是真实挂载顺序：core → tools → host。
  assert.deepEqual(parsed.rows.map((entry) => entry.id), [
    'records',
    'llm',
    'context',
    'tools',
    'agent-relation',
    'session-persistence',
    'attachments',
    'session',
    'approval',
    'tool-policy',
    'agent',
    'agent-loop',
    'planning',
    'llm-providers',
    'fs-provider',
    'fs-observation',
    'subprocess',
    'tool-fs',
    'tool-search',
    'tool-git',
    'jobs',
    'tasks',
    'workflow',
    'workspace-snapshot',
    'agent-messages',
    'todo',
    'ask-user',
    'skills',
    'mcp',
    'lsp',
    'session-tools',
    'memory',
    'web',
    'browser',
    'tool-browser',
    'sandbox',
    'shell-provider',
    'tool-shell',
    'environment',
    'present',
    'subagents',
    'delegate',
    'team',
    'telemetry',
    'system-prompt',
    'project-instructions',
    'plugins',
    'compaction',
  ])
  assert.deepEqual(parsed.sessionRows, ['session-title', 'feedback', 'schedule', 'goal'])
})

test('6) 手搓 profile 也要按 rows config 挂载', async () => {
  const { cwd, dataHome, profile } = await profileDirs([])

  // 完全手搓：不带 rowOverrides 字段。
  const manual = {
    ...profile,
    rowOverrides: undefined,
    rows: [{ id: 'sandbox', config: { enabled: false } }],
  }
  const first = await createHarness({
    cwd,
    home: dataHome,
    profile: manual,
    sandbox: 'windows-low',
    llmFactory: say('ok'),
  })
  try {
    assert.equal(first.ctx.get('sandbox'), undefined)
    assert.equal(providerName(first.ctx, 'subprocess'), 'LocalSubprocessProvider')
  } finally {
    await first.dispose()
  }

  // 展开 loadProfile 后替换 rows、留着旧的空 rowOverrides：同样生效；
  // 没被替换的缺省行不参与，`memory: false` 仍按选项关掉。
  const stale = {
    ...profile,
    rows: [
      ...profile.rows.filter((row) => row.id !== 'sandbox'),
      { id: 'sandbox', config: { enabled: false } },
    ],
  }
  assert.deepEqual(stale.rowOverrides, [])
  const second = await createHarness({
    cwd,
    home: dataHome,
    profile: stale,
    memory: false,
    sandbox: 'windows-low',
    llmFactory: say('ok'),
  })
  try {
    assert.equal(second.ctx.get('sandbox'), undefined)
    const names = second.ctx.tools.schemas().map((tool) => tool.name)
    assert.ok(!names.includes('memory_add'), `memory: false 应仍然生效: ${names.join(',')}`)
  } finally {
    await second.dispose()
  }
})

