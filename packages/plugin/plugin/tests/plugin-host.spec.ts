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
