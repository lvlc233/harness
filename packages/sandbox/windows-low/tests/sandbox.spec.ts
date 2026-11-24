/**
 * Windows 低完整性 sandbox provider 的契约测试：目录内通过、目录外拒绝。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { WindowsLowSandboxProvider } from '../src/index.ts'

test('1) 只允许 root 内的 cwd', { skip: process.platform !== 'win32' }, async () => {
  const ctx = new Context()
  const root = await mkdtemp(join(tmpdir(), 'nh-low-sandbox-'))
  const provider = new WindowsLowSandboxProvider(ctx, { root, labelRoot: false })
  const prepared = await provider.prepare({ command: 'echo ok', cwd: root })
  assert.equal(prepared.command, 'echo ok')
  await assert.rejects(
    () => provider.prepare({ command: 'echo ok', cwd: join(root, '..') }),
    /outside the sandbox root/,
  )
  await ctx.fiber.dispose()
})
