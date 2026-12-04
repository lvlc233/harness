/**
 * Windows 低完整性 sandbox provider 的契约测试：目录内通过、目录外拒绝、deny 子串。
 *
 * 打标签与低完整性令牌只能真在 Windows 上验；其它平台显式 skip 并注明原因，
 * 同时保留一条「非 Windows 构造即失败」的用例，让这个套件在 CI 上不是空跑。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { WindowsLowSandboxProvider } from '../src/index.ts'

const WINDOWS_ONLY = process.platform !== 'win32' ? 'requires Windows (icacls + low-integrity token)' : false

test('1) 只允许 root 内的 cwd', { skip: WINDOWS_ONLY }, async () => {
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

test('2) deny 子串与 sandbox-local 同语义', { skip: WINDOWS_ONLY }, async () => {
  const ctx = new Context()
  const root = await mkdtemp(join(tmpdir(), 'nh-low-sandbox-deny-'))
  const provider = new WindowsLowSandboxProvider(ctx, { root, labelRoot: false, deny: ['blocked'] })
  await assert.rejects(
    () => provider.prepare({ command: 'echo blocked', cwd: root }),
    /denied by sandbox: contains "blocked"/,
  )
  const allowed = await provider.prepare({ command: 'echo fine', cwd: root })
  assert.equal(allowed.command, 'echo fine')
  await ctx.fiber.dispose()
})

test('3) 非 Windows 平台构造即失败（这条在 Windows 上跳过）', { skip: WINDOWS_ONLY === false ? 'Windows: 构造会成功' : false }, async () => {
  const ctx = new Context()
  assert.throws(
    () => new WindowsLowSandboxProvider(ctx, { root: tmpdir(), labelRoot: false }),
    /requires Windows/,
  )
  await ctx.fiber.dispose()
})
