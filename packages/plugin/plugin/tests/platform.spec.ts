/**
 * 插件平台内核契约：工件身份与锁文件复现、安装事务（失败/中断回滚、升级/
 * 降级/卸载）、锁完整性校验、运行时工具/服务权限边界与 legacy dev 隔离。
 *
 * 全部走真实 home 目录与真实入口 import；中断用事务内部注入点模拟进程被杀，
 * 恢复用新的 `load()` 触发，不 mock 文件操作。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { PluginHost } from '../src/index.ts'
import {
  executeInstall,
  planInstall,
  TransactionInterruptedError,
} from '../src/transaction.ts'

/** 写一个插件包目录的输入。 */
interface PackageInput {
  /** 插件名，同时是目录名。 */
  name: string
  /** 版本；缺省 1.0.0。 */
  version?: string
  /** 依赖声明。 */
  dependencies?: Record<string, string>
  /** 声明的工具名；缺省 `<name>_tool`。 */
  tools?: string[]
  /** 声明的服务名。 */
  services?: string[]
  /** 入口正文；缺省注册 `tools` 里的每个工具。 */
  body?: string
}

/** 默认入口正文：注册给定工具。 */
function entrySource(tools: readonly string[]): string {
  return `export function apply(ctx) {\n${tools.map((tool) => `  ctx.tools.declare({
    name: ${JSON.stringify(tool)},
    description: ${JSON.stringify(tool)},
    parameters: { type: 'object', properties: {} },
    execute: () => ({ content: ${JSON.stringify(tool)} }),
  })`).join('\n')}\n}\n`
}

/**
 * 写一个插件包目录。
 * @param directory - 目标目录。
 * @param input - 包内容。
 */
async function writePackage(directory: string, input: PackageInput): Promise<void> {
  await mkdir(directory, { recursive: true })
  const tools = input.tools ?? [`${input.name}_tool`]
  await writeFile(join(directory, 'plugin.json'), `${JSON.stringify({
    name: input.name,
    version: input.version ?? '1.0.0',
    entry: 'index.mjs',
    ...(input.dependencies === undefined ? {} : { dependencies: input.dependencies }),
    permissions: { tools, services: input.services ?? [] },
  }, null, 2)}\n`, 'utf8')
  await writeFile(join(directory, 'index.mjs'), input.body ?? entrySource(tools), 'utf8')
}

/**
 * 建一个 home 与 PluginHost。
 * @returns home、context 与 host。
 */
async function boot(): Promise<{ home: string; ctx: Context; host: PluginHost }> {
  const home = await mkdtemp(join(tmpdir(), 'harness-plugin-platform-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  const host = new PluginHost(ctx, { home })
  return { home, ctx, host }
}

/**
 * 释放 context 并删 home。
 * @param ctx - context。
 * @param home - home。
 */
async function cleanup(ctx: Context, home: string): Promise<void> {
  await ctx.fiber.dispose()
  await rm(home, { recursive: true, force: true })
}

/**
 * 读锁文件文本。
 * @param home - home。
 * @returns 锁文件文本；不存在时 undefined。
 */
async function lockText(home: string): Promise<string | undefined> {
  try {
    return await readFile(join(home, 'plugins', 'plugins.lock.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * 断言 live 目录里没有事务临时目录与清理残留。
 * @param home - home。
 */
async function assertNoTransient(home: string): Promise<void> {
  const pluginsDir = join(home, 'plugins')
  if (!existsSync(pluginsDir)) return
  const names = await readdir(pluginsDir)
  assert.equal(names.includes('.install-journal.json'), false, 'install journal must be removed after commit')
  assert.equal(names.includes('.staging'), false, 'staging directory must be removed after commit')
  assert.equal(names.includes('.trash'), false, 'trash directory must be removed after commit')
}

/**
 * 等一小段时间，让插件里的定时器跑完。
 * @param ms - 毫秒。
 */
async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

test('1) 工件身份与锁文件：同一源目录安装到两个 home 得到同一份锁', async () => {
  const first = await boot()
  const second = await boot()
  try {
    const source = join(first.home, 'src-alpha')
    await writePackage(source, { name: 'alpha', version: '1.2.3', dependencies: {}, tools: ['alpha_tool'] })
    const firstInfo = await first.host.install(source)
    const secondInfo = await second.host.install(source)

    assert.equal(firstInfo.status, 'loaded')
    assert.equal(firstInfo.source, 'installed')
    assert.match(firstInfo.contentHash ?? '', /^sha256:[0-9a-f]{64}$/)
    assert.equal(firstInfo.contentHash, secondInfo.contentHash)
    assert.equal(firstInfo.version, '1.2.3')

    const firstLock = await lockText(first.home)
    const secondLock = await lockText(second.home)
    assert.ok(firstLock !== undefined)
    assert.equal(firstLock, secondLock, 'the same artifact must serialize to the same lock bytes')
    const parsed = JSON.parse(firstLock) as {
      schemaVersion: number
      plugins: Record<string, { version: string; contentHash: string; entry: string; dependencies: Record<string, string> }>
    }
    assert.equal(parsed.schemaVersion, 1)
    assert.deepEqual(Object.keys(parsed.plugins), ['alpha'])
    assert.equal(parsed.plugins.alpha?.version, '1.2.3')
    assert.equal(parsed.plugins.alpha?.contentHash, firstInfo.contentHash)
    assert.equal(parsed.plugins.alpha?.entry, 'index.mjs')
    assert.deepEqual(parsed.plugins.alpha?.dependencies, {})
    await assertNoTransient(first.home)
    await assertNoTransient(second.home)

    // 重复安装同一工件是 noop：锁内容和 live 都不变。
    const before = await readFile(join(first.home, 'plugins', 'alpha', 'index.mjs'), 'utf8')
    const reinstalled = await first.host.upgrade(source)
    assert.equal(reinstalled.status, 'loaded')
    assert.equal(reinstalled.contentHash, firstInfo.contentHash)
    assert.equal(await lockText(first.home), firstLock)
    assert.equal(await readFile(join(first.home, 'plugins', 'alpha', 'index.mjs'), 'utf8'), before)
  } finally {
    await cleanup(first.ctx, first.home)
    await cleanup(second.ctx, second.home)
  }
})

test('2) 升级/降级/卸载走同一事务，live 与锁同步', async () => {
  const { home, ctx, host } = await boot()
  try {
    const v1 = join(home, 'src-v1')
    const v2 = join(home, 'src-v2')
    await writePackage(v1, { name: 'alpha', version: '1.0.0', tools: ['alpha_tool'] })
    await writePackage(v2, { name: 'alpha', version: '2.0.0', tools: ['alpha_tool'], body: entrySource(['alpha_tool']) + '\n// v2\n' })
    await host.install(v1)
    const afterV1 = JSON.parse((await lockText(home))!) as { plugins: Record<string, { contentHash: string }> }

    const upgraded = await host.upgrade(v2)
    assert.equal(upgraded.version, '2.0.0')
    const liveManifest = JSON.parse(await readFile(join(home, 'plugins', 'alpha', 'plugin.json'), 'utf8')) as { version: string }
    assert.equal(liveManifest.version, '2.0.0')
    const afterV2 = JSON.parse((await lockText(home))!) as { plugins: Record<string, { contentHash: string }> }
    assert.notEqual(afterV2.plugins.alpha?.contentHash, afterV1.plugins.alpha?.contentHash)
    assert.equal(afterV2.plugins.alpha?.contentHash, upgraded.contentHash)

    const downgraded = await host.upgrade(v1)
    assert.equal(downgraded.version, '1.0.0')
    assert.equal(JSON.parse((await lockText(home))!).plugins.alpha.contentHash, downgraded.contentHash)

    assert.equal(await host.remove('alpha'), true)
    assert.equal(existsSync(join(home, 'plugins', 'alpha')), false)
    assert.deepEqual(JSON.parse((await lockText(home))!).plugins, {})
    assert.equal(host.list().some((info) => info.name === 'alpha'), false)
    await assertNoTransient(home)
  } finally {
    await cleanup(ctx, home)
  }
})

test('3) 安装失败回滚：缺失依赖与源目录中途变化都不留半成品', async () => {
  const { home, ctx, host } = await boot()
  try {
    const missingDependency = join(home, 'src-broken')
    await writePackage(missingDependency, { name: 'broken', dependencies: { ghost: '*' } })
    await assert.rejects(() => host.install(missingDependency), /depends on "ghost"/)
    assert.equal(existsSync(join(home, 'plugins', 'broken')), false)
    assert.equal(await lockText(home), undefined, 'failed first install writes no lock')
    await assertNoTransient(home)

    // 失败升级不能碰旧工件：先装 v1，再装依赖缺失的 v2。
    const v1 = join(home, 'src-alpha-v1')
    await writePackage(v1, { name: 'alpha', version: '1.0.0' })
    await host.install(v1)
    const goodLock = await lockText(home)
    const badV2 = join(home, 'src-alpha-v2')
    await writePackage(badV2, { name: 'alpha', version: '2.0.0', dependencies: { ghost: '*' } })
    await assert.rejects(() => host.upgrade(badV2), /depends on "ghost"/)
    assert.equal(existsSync(join(home, 'plugins', 'alpha')), true)
    assert.equal(await lockText(home), goodLock, 'failed upgrade keeps the old lock')
    assert.equal(host.list().find((info) => info.name === 'alpha')?.version, '1.0.0')
    await assertNoTransient(home)

    // plan 之后源目录变化：暂存区校验发现内容哈希不符，事务回滚。
    const unstable = join(home, 'src-unstable')
    await writePackage(unstable, { name: 'unstable', version: '1.0.0' })
    const plan = await planInstall(home, unstable)
    await writeFile(join(unstable, 'index.mjs'), 'export function apply() {}\n', 'utf8')
    await assert.rejects(() => executeInstall(home, plan), /changed during staging/)
    assert.equal(existsSync(join(home, 'plugins', 'unstable')), false)
    assert.equal((JSON.parse(goodLock!) as { plugins: Record<string, unknown> }).plugins.unstable, undefined)
    await assertNoTransient(home)
  } finally {
    await cleanup(ctx, home)
  }
})

test('4) 中断恢复：未提交回滚、已提交前滚', async () => {
  const { home, ctx, host } = await boot()
  try {
    const v1 = join(home, 'src-v1')
    const v2 = join(home, 'src-v2')
    await writePackage(v1, { name: 'alpha', version: '1.0.0' })
    await writePackage(v2, { name: 'alpha', version: '2.0.0', body: entrySource(['alpha_tool']) + '\n// v2\n' })
    await host.install(v1)
    const lockV1 = await lockText(home)

    // 在 activated 之后中断：锁还没写，属于未提交；恢复必须回滚到 v1。
    const rollbackPlan = await planInstall(home, v2, { replace: true })
    await assert.rejects(
      () => executeInstall(home, rollbackPlan, { interruptAt: 'activated' }),
      (error: unknown) => error instanceof TransactionInterruptedError,
    )
    assert.equal(host.list().find((info) => info.name === 'alpha')?.version, '1.0.0')
    await host.load()
    assert.equal(host.list().find((info) => info.name === 'alpha')?.version, '1.0.0')
    assert.equal(await lockText(home), lockV1)
    await assertNoTransient(home)

    // 在 committed 之后中断：锁已经是 v2；恢复必须前滚到 v2。
    const forwardPlan = await planInstall(home, v2, { replace: true })
    await assert.rejects(
      () => executeInstall(home, forwardPlan, { interruptAt: 'committed' }),
      (error: unknown) => error instanceof TransactionInterruptedError,
    )
    await host.load()
    assert.equal(host.list().find((info) => info.name === 'alpha')?.version, '2.0.0')
    assert.equal(host.list().find((info) => info.name === 'alpha')?.status, 'loaded')
    const lockV2 = JSON.parse((await lockText(home))!) as { plugins: Record<string, { version: string }> }
    assert.equal(lockV2.plugins.alpha?.version, '2.0.0')
    await assertNoTransient(home)
  } finally {
    await cleanup(ctx, home)
  }
})

test('5) 锁完整性：live 被改动或删除都在加载期明确失败', async () => {
  const { home, ctx, host } = await boot()
  try {
    const source = join(home, 'src-alpha')
    await writePackage(source, { name: 'alpha' })
    await host.install(source)
    const lock = await lockText(home)

    await writeFile(join(home, 'plugins', 'alpha', 'index.mjs'), entrySource(['alpha_tool']) + '\n// tampered\n', 'utf8')
    await host.load()
    const tampered = host.list().find((info) => info.name === 'alpha')
    assert.equal(tampered?.status, 'failed')
    assert.match(tampered?.error ?? '', /content hash mismatch/)
    assert.equal(ctx.tools.schemas().some((schema) => schema.name === 'alpha_tool'), false)
    assert.equal(await lockText(home), lock, 'loading never rewrites the lock')

    await rm(join(home, 'plugins', 'alpha'), { recursive: true, force: true })
    await host.load()
    const missing = host.list().find((info) => info.name === 'alpha')
    assert.equal(missing?.status, 'failed')
    assert.match(missing?.error ?? '', /recorded in plugins\.lock\.json but missing/)
    assert.equal(await host.remove('alpha'), true)
    assert.deepEqual(JSON.parse((await lockText(home))!).plugins, {})
    await host.load()
    assert.equal(host.list().some((info) => info.name === 'alpha'), false)
  } finally {
    await cleanup(ctx, home)
  }
})

test('6) 运行时权限：未声明的工具/服务不能注册，异步注册同样被拒', async () => {
  const { home, ctx, host } = await boot()
  const probe = globalThis as {
    __pluginAsyncDenied?: string
    __pluginClosedDenied?: string
    __latePluginRegister?: () => void
  }
  try {
    // 未声明工具：注册点直接失败，且同一次 apply 里已注册的工具被撤回。
    await writePackage(join(home, 'plugins', 'rogue-tool'), {
      name: 'rogue-tool',
      tools: ['allowed_tool'],
      body: `export function apply(ctx) {
  ctx.tools.declare({ name: 'allowed_tool', description: 'x', parameters: { type: 'object', properties: {} }, execute: () => ({ content: 'x' }) })
  ctx.tools.declare({ name: 'rogue_tool', description: 'x', parameters: { type: 'object', properties: {} }, execute: () => ({ content: 'x' }) })
}`,
    })
    // 未声明服务：ctx.provide 在注册点直接失败。
    await writePackage(join(home, 'plugins', 'rogue-service'), {
      name: 'rogue-service',
      tools: [],
      services: [],
      body: 'export function apply(ctx) { ctx.provide(\'rogue_service\', { ok: true }) }',
    })
    // 异步注册未声明工具：apply 返回后仍然按声明拦下。
    await writePackage(join(home, 'plugins', 'async-tool'), {
      name: 'async-tool',
      tools: [],
      body: `export function apply(ctx) {
  setTimeout(() => {
    try {
      ctx.tools.declare({ name: 'late_tool', description: 'x', parameters: { type: 'object', properties: {} }, execute: () => ({ content: 'x' }) })
    } catch (error) {
      globalThis.__pluginAsyncDenied = error.message
    }
  }, 10)
}`,
    })
    // 卸载后迟到的注册：作用域已关闭，同样拒绝。
    await writePackage(join(home, 'plugins', 'late-plugin'), {
      name: 'late-plugin',
      tools: ['late_plugin_tool'],
      body: `export function apply(ctx) {
  ctx.tools.declare({ name: 'late_plugin_tool', description: 'x', parameters: { type: 'object', properties: {} }, execute: () => ({ content: 'x' }) })
  globalThis.__latePluginRegister = () => ctx.tools.declare({ name: 'late_plugin_tool', description: 'x', parameters: { type: 'object', properties: {} }, execute: () => ({ content: 'x' }) })
}`,
    })

    await host.load()
    const rogueTool = host.list().find((info) => info.name === 'rogue-tool')
    assert.equal(rogueTool?.status, 'failed')
    assert.match(rogueTool?.error ?? '', /registered but not declared: rogue_tool/)
    assert.equal(ctx.tools.schemas().some((schema) => schema.name === 'allowed_tool'), false)
    assert.equal(ctx.tools.schemas().some((schema) => schema.name === 'rogue_tool'), false)

    const rogueService = host.list().find((info) => info.name === 'rogue-service')
    assert.equal(rogueService?.status, 'failed')
    assert.match(rogueService?.error ?? '', /service permissions mismatch.*provided but not declared: rogue_service/)
    assert.equal(ctx.get('rogue_service', false), undefined)

    await delay(30)
    assert.match(probe.__pluginAsyncDenied ?? '', /registered but not declared: late_tool/)
    assert.equal(ctx.tools.schemas().some((schema) => schema.name === 'late_tool'), false)

    // declared service 正常注册；卸载后撤回。
    await writePackage(join(home, 'plugins', 'service-ok'), {
      name: 'service-ok',
      tools: [],
      services: ['alpha_service'],
      body: 'export function apply(ctx) { ctx.provide(\'alpha_service\', { ok: true }) }',
    })
    await host.load()
    assert.equal(host.list().find((info) => info.name === 'service-ok')?.status, 'loaded')
    assert.deepEqual(ctx.get('alpha_service', false), { ok: true })
    await host.unload('service-ok')
    assert.equal(ctx.get('alpha_service', false), undefined)

    // 卸载后迟到的注册被作用域关闭拦住。
    const late = host.list().find((info) => info.name === 'late-plugin')
    assert.equal(late?.status, 'loaded')
    await host.unload('late-plugin')
    try {
      probe.__latePluginRegister?.()
    } catch (error) {
      probe.__pluginClosedDenied = error instanceof Error ? error.message : String(error)
    }
    assert.match(probe.__pluginClosedDenied ?? '', /scope is closed/)
    assert.equal(ctx.tools.schemas().some((schema) => schema.name === 'late_plugin_tool'), false)
  } finally {
    delete probe.__pluginAsyncDenied
    delete probe.__pluginClosedDenied
    delete probe.__latePluginRegister
    await cleanup(ctx, home)
  }
})

test('7) legacy 裸 .mjs 只作 dev：可加载、不进安装与锁文件', async () => {
  const { home, ctx, host } = await boot()
  try {
    await mkdir(join(home, 'plugins'), { recursive: true })
    await writeFile(join(home, 'plugins', 'legacy.mjs'), entrySource(['legacy_tool']), 'utf8')
    await host.load()
    const legacy = host.list().find((info) => info.name === 'legacy')
    assert.equal(legacy?.status, 'loaded')
    assert.equal(legacy?.kind, 'legacy')
    assert.equal(legacy?.source, 'dev')
    assert.equal(legacy?.contentHash, undefined)
    assert.equal(existsSync(join(home, 'plugins', 'plugins.lock.json')), false)

    await assert.rejects(
      () => host.install(join(home, 'plugins', 'legacy.mjs')),
      /not a directory.*dev-only/,
    )
    assert.equal(await host.remove('legacy'), false)
    assert.equal(existsSync(join(home, 'plugins', 'legacy.mjs')), true)

    const source = join(home, 'src-alpha')
    await writePackage(source, { name: 'alpha' })
    await host.install(source)
    const lock = JSON.parse((await lockText(home))!) as { plugins: Record<string, unknown> }
    assert.deepEqual(Object.keys(lock.plugins), ['alpha'], 'legacy files never enter the lock')
    assert.equal(host.list().find((info) => info.name === 'legacy')?.status, 'loaded')
  } finally {
    await cleanup(ctx, home)
  }
})
