/**
 * Windows 低完整性 provider 的契约测试：低令牌输出、目录内可写、目录外不可写。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { WindowsLowSubprocessProvider } from '../src/index.ts'

test('1) 低完整性进程可以输出', { skip: process.platform !== 'win32' }, async () => {
  const ctx = new Context()
  const root = await mkdtemp(join(tmpdir(), 'nh-low-out-'))
  const provider = new WindowsLowSubprocessProvider(ctx, { root })
  const handle = provider.spawn({ command: 'echo LOW_OUTPUT', cwd: root, shell: true })
  let output = ''
  handle.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8') })
  const exit = await handle.exited
  assert.equal(exit.code, 0)
  assert.match(output, /LOW_OUTPUT/)
  await ctx.fiber.dispose()
})

test('2) 只允许写低完整性标签目录', { skip: process.platform !== 'win32' }, async () => {
  const ctx = new Context()
  const root = await mkdtemp(join(tmpdir(), 'nh-low-root-'))
  execFileSync('icacls', [root, '/setintegritylevel', '(OI)(CI)L'], { windowsHide: true })
  const provider = new WindowsLowSubprocessProvider(ctx, { root })
  const inside = provider.spawn({ command: 'echo INSIDE > inside.txt', cwd: root, shell: true })
  assert.equal((await inside.exited).code, 0)
  assert.equal((await readFile(join(root, 'inside.txt'), 'utf8')).trim(), 'INSIDE')

  const outsideDir = await mkdtemp(join(process.cwd(), 'tmp', 'nh-low-outside-'))
  execFileSync('icacls', [outsideDir, '/setintegritylevel', 'M'], { windowsHide: true })
  const outside = provider.spawn({ command: 'echo OUTSIDE > outside.txt', cwd: outsideDir, shell: true })
  await outside.exited
  await assert.rejects(() => readFile(join(outsideDir, 'outside.txt'), 'utf8'))
  await rm(outsideDir, { recursive: true, force: true })
  await ctx.fiber.dispose()
})
