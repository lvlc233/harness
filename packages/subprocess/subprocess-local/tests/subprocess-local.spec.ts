/**
 * 本地 subprocess provider 的契约测试：输出、退出码、kill 与启动失败。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { LocalSubprocessProvider } from '../src/index.ts'

test('1) 收集输出与退出码', async () => {
  const ctx = new Context()
  const provider = new LocalSubprocessProvider(ctx)
  const handle = provider.spawn({
    command: 'node',
    args: ['-e', "console.log('ok')"],
  })
  let output = ''
  handle.stdout.on('data', (chunk: Buffer) => { output += chunk.toString() })
  const exit = await handle.exited
  assert.equal(exit.code, 0)
  assert.match(output, /ok/)
  await ctx.fiber.dispose()
})

test('2) 非零退出与 kill', async () => {
  const ctx = new Context()
  const provider = new LocalSubprocessProvider(ctx)
  const failed = provider.spawn({ command: 'node', args: ['-e', 'process.exit(3)'] })
  assert.equal((await failed.exited).code, 3)

  const long = provider.spawn({ command: 'node', args: ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 15000)'] })
  long.kill()
  const exit = await long.exited
  assert.notEqual(exit.code, 0)
  await ctx.fiber.dispose()
})

test('3) 启动失败带错误文本', async () => {
  const ctx = new Context()
  const provider = new LocalSubprocessProvider(ctx)
  const handle = provider.spawn({ command: 'definitely-not-a-command-xyz' })
  const exit = await handle.exited
  assert.equal(exit.code, null)
  assert.equal(typeof exit.error, 'string')
  await ctx.fiber.dispose()
})
