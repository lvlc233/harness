/**
 * 本地 shell provider 的契约测试：输出、退出码、超时、截断与目录。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { LocalShellProvider } from '../src/index.ts'

/**
 * 在临时目录上启动 provider。
 * @returns context 与 provider。
 */
async function boot() {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-shell-local-'))
  const ctx = new Context()
  const provider = new LocalShellProvider(ctx, { cwd, timeoutMs: 5000 })
  return { ctx, cwd, provider }
}

test('1) 执行命令并合并输出', async () => {
  const { ctx, provider } = await boot()
  const result = await provider.run({ command: 'node -e "console.log(\'ok\')"' })
  assert.equal(result.exitCode, 0)
  assert.equal(result.timedOut, false)
  assert.match(result.output, /ok/)
  await ctx.fiber.dispose()
})

test('2) 非零退出码被保留', async () => {
  const { ctx, provider } = await boot()
  const result = await provider.run({ command: 'node -e "process.exit(3)"' })
  assert.equal(result.exitCode, 3)
  await ctx.fiber.dispose()
})

test('3) 超时 kill 并标记', async () => {
  const { ctx, provider } = await boot()
  const result = await provider.run({
    command: 'node -e "setTimeout(() => {}, 2000)"',
    timeoutMs: 50,
  })
  assert.equal(result.timedOut, true)
  await ctx.fiber.dispose()
})

test('4) 输出按上限截断', async () => {
  const { ctx, provider } = await boot()
  const result = await provider.run({
    command: 'node -e "console.log(\'x\'.repeat(1000))"',
    maxOutputBytes: 10,
  })
  assert.equal(result.truncated, true)
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 10)
  await ctx.fiber.dispose()
})

test('5) 使用指定目录，空命令报错', async () => {
  const { ctx, cwd, provider } = await boot()
  await writeFile(join(cwd, 'marker.txt'), 'x', 'utf8')
  const result = await provider.run({ command: `node -e "console.log(require('fs').existsSync('marker.txt'))"` })
  assert.match(result.output, /true/)
  await assert.rejects(() => provider.run({ command: '  ' }), /non-empty/)
  await ctx.fiber.dispose()
})
