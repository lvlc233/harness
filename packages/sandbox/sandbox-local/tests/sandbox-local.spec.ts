/**
 * 本地 sandbox 策略的契约测试：目录限制与命令拒绝。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { LocalSandboxProvider } from '../src/index.ts'

test('1) 根目录内放行，根目录外拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-sandbox-'))
  const ctx = new Context()
  const sandbox = new LocalSandboxProvider(ctx, { root })
  assert.deepEqual(await sandbox.prepare({ command: 'echo ok', cwd: root }), { command: 'echo ok', cwd: root })
  await assert.rejects(
    () => sandbox.prepare({ command: 'echo ok', cwd: join(root, '..') }),
    /escapes the sandbox root/,
  )
  await ctx.fiber.dispose()
})

test('2) deny 子串拒绝命令', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-sandbox-'))
  const ctx = new Context()
  const sandbox = new LocalSandboxProvider(ctx, { root, deny: ['rm ', 'del '] })
  await assert.rejects(() => sandbox.prepare({ command: 'rm file', cwd: root }), /denied by sandbox/)
  assert.equal((await sandbox.prepare({ command: 'echo keep', cwd: root })).command, 'echo keep')
  await ctx.fiber.dispose()
})
