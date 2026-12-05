/**
 * 插件包管理契约：依赖拓扑、缺失/版本/禁用/环错误、工具权限比对、
 * install/remove/enable/disable/reload 与 legacy 兼容。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { PluginHost } from '../src/index.ts'

/** 一个清单的最小形状。 */
interface ManifestInput {
  name: string
  version?: string
  dependencies?: Record<string, string>
  tools?: string[]
  body?: string
}

/**
 * 写入一个插件包目录。
 * @param home - harness home。
 * @param packageDir - 包目录（绝对路径）。
 * @param input - 清单字段与入口正文。
 */
async function writePackage(_home: string, packageDir: string, input: ManifestInput): Promise<void> {
  const dir = packageDir
  await mkdir(dir, { recursive: true })
  const manifest = {
    name: input.name,
    version: input.version ?? '1.0.0',
    entry: 'index.mjs',
    ...(input.dependencies === undefined ? {} : { dependencies: input.dependencies }),
    permissions: { tools: input.tools ?? [`${input.name}_tool`] },
  }
  await writeFile(join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8')
  const tools = input.tools ?? [`${input.name}_tool`]
  await writeFile(join(dir, 'index.mjs'), input.body ?? `
export function apply(ctx) {
${tools.map((tool) => `  ctx.tools.declare({
    name: '${tool}',
    description: '${tool}',
    parameters: { type: 'object', properties: {} },
    execute: () => ({ content: '${tool}' }),
  })`).join('\n')}
}
`, 'utf8')
}

/**
 * 建一个 home 与 PluginHost。
 * @returns context、home 与 host。
 */
async function boot(): Promise<{ ctx: Context; home: string; host: PluginHost }> {
  const home = await mkdtemp(join(tmpdir(), 'harness-plugin-pkg-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  const host = new PluginHost(ctx, { home })
  return { ctx, home, host }
}

/**
 * 按名字取状态。
 * @param host - 插件宿主。
 * @param name - 插件名。
 * @returns 状态。
 */
function infoOf(host: PluginHost, name: string) {
  return host.list().find((entry) => entry.name === name)
}

test('1) 两个有依赖的包按依赖顺序加载', async () => {
  const { ctx, home, host } = await boot()
  await writePackage(home, join(home, 'plugins', 'a'), { name: 'a' })
  await writePackage(home, join(home, 'plugins', 'b'), {
    name: 'b',
    dependencies: { a: '^1.0.0' },
  })
  const infos = await host.load()
  assert.deepEqual(infos.map((info) => info.name), ['a', 'b'])
  assert.equal(infos.every((info) => info.status === 'loaded'), true)
  assert.deepEqual(infoOf(host, 'b')?.dependencies, { a: '^1.0.0' })
  await ctx.fiber.dispose()
})

test('2) 缺失、版本不满足、被禁用与成环都在加载期报错', async () => {
  const missing = await boot()
  await writePackage(missing.home, join(missing.home, 'plugins', 'c'), {
    name: 'c',
    dependencies: { ghost: '^1.0.0' },
  })
  await missing.host.load()
  assert.match(infoOf(missing.host, 'c')?.error ?? '', /depends on missing plugin "ghost"/)
  assert.equal(infoOf(missing.host, 'c')?.status, 'blocked')
  await missing.ctx.fiber.dispose()

  const version = await boot()
  await writePackage(version.home, join(version.home, 'plugins', 'a'), { name: 'a', version: '1.2.0' })
  await writePackage(version.home, join(version.home, 'plugins', 'b'), {
    name: 'b',
    dependencies: { a: '^2.0.0' },
  })
  await version.host.load()
  assert.match(infoOf(version.host, 'b')?.error ?? '', /requires "a" \^2\.0\.0, but 1\.2\.0 is installed/)
  await version.ctx.fiber.dispose()

  const disabled = await boot()
  await writePackage(disabled.home, join(disabled.home, 'plugins', 'a'), { name: 'a' })
  await writePackage(disabled.home, join(disabled.home, 'plugins', 'b'), {
    name: 'b',
    dependencies: { a: '^1.0.0' },
  })
  await writeFile(join(disabled.home, 'plugins.json'), JSON.stringify({ disabled: ['a'] }), 'utf8')
  await disabled.host.load()
  assert.equal(infoOf(disabled.host, 'a')?.status, 'disabled')
  assert.equal(infoOf(disabled.host, 'b')?.status, 'blocked')
  assert.match(infoOf(disabled.host, 'b')?.error ?? '', /dependency "a" is disabled/)
  await disabled.ctx.fiber.dispose()

  const cycle = await boot()
  await writePackage(cycle.home, join(cycle.home, 'plugins', 'x'), { name: 'x', dependencies: { y: '^1.0.0' } })
  await writePackage(cycle.home, join(cycle.home, 'plugins', 'y'), { name: 'y', dependencies: { x: '^1.0.0' } })
  await cycle.host.load()
  assert.match(infoOf(cycle.host, 'x')?.error ?? '', /dependency cycle/)
  assert.match(infoOf(cycle.host, 'y')?.error ?? '', /dependency cycle/)
  await cycle.ctx.fiber.dispose()
})

test('3) 工具权限：声明与实际注册必须精确一致', async () => {
  const missing = await boot()
  await writePackage(missing.home, join(missing.home, 'plugins', 'p'), {
    name: 'p',
    tools: ['declared_tool'],
    body: `export function apply(ctx) { ctx.tools.declare({ name: 'other_tool', description: 'x', parameters: { type: 'object', properties: {} }, execute: () => ({ content: 'x' }) }) }`,
  })
  await missing.host.load()
  const mismatch = infoOf(missing.host, 'p')
  assert.equal(mismatch?.status, 'failed')
  assert.match(mismatch?.error ?? '', /declared but not registered: declared_tool/)
  assert.match(mismatch?.error ?? '', /registered but not declared: other_tool/)
  assert.equal(missing.ctx.tools.schemas().some((schema) => schema.name === 'other_tool'), false)
  await missing.ctx.fiber.dispose()

  const extra = await boot()
  await writePackage(extra.home, join(extra.home, 'plugins', 'q'), {
    name: 'q',
    tools: ['q_tool', 'never_registered'],
    body: `export function apply(ctx) {
  ctx.tools.declare({ name: 'q_tool', description: 'q', parameters: { type: 'object', properties: {} }, execute: () => ({ content: 'q' }) })
}`,
  })
  await extra.host.load()
  assert.match(infoOf(extra.host, 'q')?.error ?? '', /declared but not registered: never_registered/)
  await extra.ctx.fiber.dispose()
})

test('4) enable：依赖被禁用时失败，按序启用后成功；disable：有启用依赖方时拒绝', async () => {
  const { ctx, home, host } = await boot()
  await writePackage(home, join(home, 'plugins', 'a'), { name: 'a' })
  await writePackage(home, join(home, 'plugins', 'b'), { name: 'b', dependencies: { a: '^1.0.0' } })
  await writeFile(join(home, 'plugins.json'), JSON.stringify({ disabled: ['a', 'b'] }), 'utf8')
  await host.load()
  assert.equal(infoOf(host, 'a')?.status, 'disabled')
  // 依赖被禁用：依赖方 blocked，而不是静默一起启用。
  assert.equal(infoOf(host, 'b')?.status, 'blocked')

  await assert.rejects(() => host.enable('b'), /dependency "a" is disabled/)
  assert.equal(infoOf(host, 'b')?.status, 'blocked')
  const enabledA = await host.enable('a')
  assert.equal(enabledA.status, 'loaded')
  assert.equal(infoOf(host, 'a')?.status, 'loaded')
  await host.enable('b')
  assert.equal(infoOf(host, 'b')?.status, 'loaded')

  await assert.rejects(() => host.disable('a'), /enabled plugins depend on it: b/)
  await host.disable('b')
  await host.disable('a')
  assert.equal(infoOf(host, 'a')?.status, 'disabled')
  await ctx.fiber.dispose()
})

test('5) install/remove 真操作 home 目录，删依赖后启用明确失败', async () => {
  const { ctx, home, host } = await boot()
  const sources = await mkdtemp(join(tmpdir(), 'harness-plugin-src-'))
  await writePackage(home, join(sources, 'a-src'), { name: 'a' })
  await writePackage(home, join(sources, 'b-src'), { name: 'b', dependencies: { a: '^1.0.0' } })

  const installedA = await host.install(join(sources, 'a-src'))
  const installedB = await host.install(join(sources, 'b-src'))
  assert.equal(installedA.status, 'loaded')
  assert.equal(installedB.status, 'loaded')
  assert.deepEqual(host.list().map((entry) => entry.name), ['a', 'b'])
  assert.equal((await readFile(join(home, 'plugins', 'a', 'plugin.json'), 'utf8')).includes('"a"'), true)
  await assert.rejects(() => host.install(join(sources, 'a-src')), /already installed/)

  assert.equal(await host.remove('a'), true)
  assert.equal(infoOf(host, 'b')?.status, 'blocked')
  assert.match(infoOf(host, 'b')?.error ?? '', /missing plugin "a"/)
  await assert.rejects(() => host.enable('b'), /dependency "a" is not installed/)

  // 重新安装依赖后按依赖顺序恢复。
  const reinstalled = await host.install(join(sources, 'a-src'))
  assert.equal(reinstalled.status, 'loaded')
  assert.equal(infoOf(host, 'b')?.status, 'loaded')
  await ctx.fiber.dispose()
})

test('6) install 拒绝坏清单且不复制；legacy 裸文件仍加载', async () => {
  const { ctx, home, host } = await boot()
  const bad = await mkdtemp(join(tmpdir(), 'harness-plugin-bad-'))
  await writeFile(join(bad, 'plugin.json'), '{ not json', 'utf8')
  await assert.rejects(() => host.install(bad), /not valid JSON|JSON/)
  await assert.rejects(() => readFile(join(home, 'plugins', 'bad', 'plugin.json'), 'utf8'))

  await mkdir(join(home, 'plugins'), { recursive: true })
  await writeFile(join(home, 'plugins', 'legacy.mjs'), `
export function apply(ctx) {
  ctx.tools.declare({ name: 'legacy_tool', description: 'x', parameters: { type: 'object', properties: {} }, execute: () => ({ content: 'x' }) })
}
`, 'utf8')
  await host.load()
  const legacy = infoOf(host, 'legacy')
  assert.equal(legacy?.status, 'loaded')
  assert.equal(legacy?.kind, 'legacy')
  await host.disable('legacy')
  assert.equal(infoOf(host, 'legacy')?.status, 'disabled')
  await host.enable('legacy')
  assert.equal(infoOf(host, 'legacy')?.status, 'loaded')
  await ctx.fiber.dispose()
})

test('7) reload 按依赖顺序重建全部插件', async () => {
  const { ctx, home, host } = await boot()
  await writePackage(home, join(home, 'plugins', 'a'), { name: 'a' })
  await writePackage(home, join(home, 'plugins', 'b'), { name: 'b', dependencies: { a: '^1.0.0' } })
  await host.load()
  const reloaded = await host.reload('b')
  assert.equal(reloaded.status, 'loaded')
  assert.deepEqual(host.list().map((entry) => entry.name), ['a', 'b'])
  assert.equal(ctx.tools.schemas().some((schema) => schema.name === 'a_tool'), true)
  assert.equal(ctx.tools.schemas().some((schema) => schema.name === 'b_tool'), true)
  await ctx.fiber.dispose()
})
