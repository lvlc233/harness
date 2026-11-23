/**
 * 插件的契约测试：注册工具、加载失败、缺少 apply 与空目录。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { loadPlugins } from '../src/index.ts'

/**
 * 建一个带插件的 home 与 ctx。
 * @param files - 文件名到内容。
 * @returns home 与 ctx。
 */
async function boot(files: Record<string, string>) {
  const home = await mkdtemp(join(tmpdir(), 'harness-plugin-'))
  await mkdir(join(home, 'plugins'), { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(home, 'plugins', name), content, 'utf8')
  }
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  return { home, ctx }
}

test('1) 插件注册工具并可执行', async () => {
  const { home, ctx } = await boot({
    'ping.mjs': `
export const version = '1.2.3'
export function apply(ctx) {
  ctx.tools.declare({
    name: 'plugin_ping',
    description: 'ping',
    parameters: { type: 'object', properties: {} },
    execute: () => ({ content: 'pong' }),
  })
}
`,
  })
  const infos = await loadPlugins(ctx, { home })
  assert.equal(infos.length, 1)
  assert.equal(infos[0]?.error, undefined)
  assert.equal(infos[0]?.version, '1.2.3')
  const execution = await ctx.tools.execute([
    { callId: 'c1', name: 'plugin_ping', arguments: '{}' },
  ])
  assert.equal(execution.results[0]?.content, 'pong')
  await ctx.fiber.dispose()
})

test('2) 抛错与缺少 apply 被记录，不炸宿主', async () => {
  const { home, ctx } = await boot({
    'bad.mjs': 'export function apply() { throw new Error("boom") }',
    'empty.mjs': 'export const x = 1',
  })
  const infos = await loadPlugins(ctx, { home })
  assert.equal(infos.length, 2)
  assert.match(infos.find((info) => info.name === 'bad')?.error ?? '', /boom/)
  assert.match(infos.find((info) => info.name === 'empty')?.error ?? '', /does not export apply/)
  await ctx.fiber.dispose()
})

test('3) 没有插件目录时为空', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-plugin-'))
  const ctx = new Context()
  assert.deepEqual(await loadPlugins(ctx, { home }), [])
  await ctx.fiber.dispose()
})
