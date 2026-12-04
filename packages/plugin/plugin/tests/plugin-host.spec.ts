/**
 * 插件生命周期契约：加载、重载、禁用、启用与卸载。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { PluginHost } from '../src/index.ts'

test('1) load / reload / disable / enable 管理工具生命周期', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-plugin-host-'))
  await mkdir(join(home, 'plugins'), { recursive: true })
  await writeFile(join(home, 'plugins', 'lifecycle.mjs'), `
export function apply(ctx) {
  return ctx.tools.declare({
    name: 'life_tool',
    description: 'lifecycle',
    parameters: { type: 'object', properties: {} },
    execute: () => ({ content: 'ok' }),
  })
}
`, 'utf8')

  const ctx = new Context()
  await ctx.use(ToolRegistry)
  const host = new PluginHost(ctx, { home })
  const loaded = await host.load()
  assert.equal(loaded[0]?.status, 'loaded')
  assert.ok(ctx.tools.schemas().some((tool) => tool.name === 'life_tool'))

  await host.reload('lifecycle')
  assert.equal(ctx.tools.schemas().filter((tool) => tool.name === 'life_tool').length, 1)

  await host.disable('lifecycle')
  assert.equal(ctx.tools.schemas().some((tool) => tool.name === 'life_tool'), false)
  assert.match(await readFile(join(home, 'plugins.json'), 'utf8'), /lifecycle/)

  await host.enable('lifecycle')
  assert.ok(ctx.tools.schemas().some((tool) => tool.name === 'life_tool'))

  await host.dispose()
  assert.equal(ctx.tools.schemas().some((tool) => tool.name === 'life_tool'), false)
  await ctx.fiber.dispose()
})

test('2) api.declareTool 注册 agent scoped 工具并在卸载时移除', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-plugin-scope-'))
  await mkdir(join(home, 'plugins'), { recursive: true })
  await writeFile(join(home, 'plugins', 'scoped.mjs'), `
export function apply(ctx, api) {
  api.declareTool('agent-1', {
    name: 'scoped_tool',
    description: 'scoped',
    parameters: { type: 'object', properties: {} },
    execute: () => ({ content: 'ok' }),
  })
}
`, 'utf8')
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  const host = new PluginHost(ctx, { home })
  await host.load()
  assert.equal(ctx.tools.schemas().some((tool) => tool.name === 'scoped_tool'), false)
  assert.equal(ctx.tools.schemas(undefined, 'agent-1').some((tool) => tool.name === 'scoped_tool'), true)
  await host.unload('scoped')
  assert.equal(ctx.tools.schemas(undefined, 'agent-1').some((tool) => tool.name === 'scoped_tool'), false)
  await host.dispose()
  await ctx.fiber.dispose()
})

test('3) 插件在独立作用域里执行，disable 撤回监听与 effect', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-plugin-fiber-'))
  await mkdir(join(home, 'plugins'), { recursive: true })
  // 插件不返回 disposer：撤回必须由它自己那个 fiber 完成。
  await writeFile(join(home, 'plugins', 'listener.mjs'), `
const probe = globalThis.__pluginFiberProbe ??= { pings: 0, setup: 0, cleanup: 0 }
export function apply(ctx) {
  ctx.on('probe/ping', () => { probe.pings += 1 })
  ctx.effect(() => {
    probe.setup += 1
    return () => { probe.cleanup += 1 }
  })
}
`, 'utf8')
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  const host = new PluginHost(ctx, { home })
  await host.load()
  const probe = (globalThis as { __pluginFiberProbe?: { pings: number; setup: number; cleanup: number } }).__pluginFiberProbe
  assert.deepEqual(probe, { pings: 0, setup: 1, cleanup: 0 })
  const emit = (ctx as unknown as { emit(name: string): void }).emit.bind(ctx)
  emit('probe/ping')
  assert.equal(probe!.pings, 1)

  await host.disable('listener')
  assert.equal(probe!.cleanup, 1)
  emit('probe/ping')
  assert.equal(probe!.pings, 1)

  await host.dispose()
  await ctx.fiber.dispose()
})