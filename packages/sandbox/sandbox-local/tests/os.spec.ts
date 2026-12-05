/**
 * Linux/macOS OS sandbox 的参数与 profile 契约测试，以及 full-access /
 * unavailable provider 的失败关闭行为。
 *
 * 真实 bwrap / sandbox-exec 只能在对应平台执行；这里用纯函数与注入 runner
 * 覆盖参数、段选择、runner 缺失，平台守卫用例在其它平台反向验证。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from 'cordis'
import {
  bwrapArguments,
  buildSeatbeltProfile,
  FullAccessSandboxProvider,
  LinuxBwrapSandboxProvider,
  LocalSandboxProvider,
  MacosSeatbeltSandboxProvider,
  quoteShell,
  shellJoin,
  UnavailableSandboxProvider,
} from '../src/index.ts'

test('1) bwrap 参数：workspace-write bind 工作区与 tmpfs，read-only 只读挂载', () => {
  const root = '/workspace/project'
  const cwd = join(root, 'sub')
  const write = bwrapArguments('workspace-write', root, cwd, 'echo hi')
  assert.deepEqual(write.slice(0, 7), ['--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--proc'])
  assert.equal(write.includes('--bind'), true)
  const bindIndex = write.indexOf('--bind')
  assert.equal(write[bindIndex + 1], resolve(root))
  assert.equal(write[bindIndex + 2], resolve(root))
  assert.equal(write.includes('--tmpfs'), true)
  assert.equal(write.includes('TMPDIR'), true)
  assert.equal(write[write.length - 3], '/bin/sh')
  assert.equal(write[write.length - 2], '-c')
  assert.equal(write[write.length - 1], 'echo hi')

  const read = bwrapArguments('read-only', root, cwd, 'cat a')
  assert.equal(read.includes('--bind'), false)
  assert.equal(read.includes('--tmpfs'), false)
  assert.equal(read.includes('TMPDIR'), false)
  assert.equal(read[read.length - 1], 'cat a')
})

test('2) shell 引号：单引号命令不会逃出包装', () => {
  assert.equal(quoteShell('plain'), "'plain'")
  assert.equal(quoteShell("a'b"), "'a'\\''b'")
  assert.equal(shellJoin(['x', "a b", "c'd"]), "'x' 'a b' 'c'\\''d'")
})

test('3) server 的 cwd/deny 与 full-access / unavailable 语义', async () => {
  const ctx = new Context()
  const root = await mkdtemp(join(tmpdir(), 'nh-full-'))
  const local = new LocalSandboxProvider(ctx, { root, deny: ['blocked'] })
  await assert.rejects(() => local.prepare({ command: 'echo blocked', cwd: root }), /denied by sandbox/)

  const fullCtx = new Context()
  const full = new FullAccessSandboxProvider(fullCtx, { root })
  try {
    const prepared = await full.prepare({ command: 'echo ok', cwd: root })
    assert.equal(prepared.command, 'echo ok')
    assert.equal(prepared.access, 'danger-full-access')
    assert.equal(prepared.enforcement, 'full')
    await assert.rejects(
      () => full.prepare({ command: 'echo ok', cwd: root, access: 'read-only' }),
      /no sandbox backend/,
    )
    await assert.rejects(
      () => full.prepare({ command: 'echo ok', cwd: join(root, '..') }),
      /escapes the sandbox root/,
    )
  } finally {
    await fullCtx.fiber.dispose()
  }

  const unavailableCtx = new Context()
  const unavailable = new UnavailableSandboxProvider(unavailableCtx, 'no OS backend for this platform')
  try {
    await assert.rejects(
      () => unavailable.prepare({ command: 'echo nope', cwd: '/tmp' }),
      /SANDBOX_UNAVAILABLE|no sandbox backend/,
    )
  } finally {
    await unavailableCtx.fiber.dispose()
  }
  await ctx.fiber.dispose()
})

test('4) Linux provider：runner 缺失失败关闭，存在时生成可执行命令', { skip: process.platform !== 'linux' ? 'requires Linux (bwrap)' : false }, async () => {
  const missingCtx = new Context()
  const missing = new LinuxBwrapSandboxProvider(missingCtx, {
    root: '/tmp',
    runner: '/nonexistent/bwrap-does-not-exist',
  })
  try {
    await assert.rejects(
      () => missing.prepare({ command: 'echo hi', cwd: '/tmp' }),
      /SANDBOX_UNAVAILABLE|no sandbox backend/,
    )
  } finally {
    await missingCtx.fiber.dispose()
  }

  const ctx = new Context()
  const fake = new LinuxBwrapSandboxProvider(ctx, { root: '/tmp', runner: '/bin/true' })
  try {
    const prepared = await fake.prepare({ command: 'echo hi', cwd: '/tmp' })
    assert.equal(prepared.access, 'workspace-write')
    assert.equal(prepared.enforcement, 'full')
    assert.match(prepared.command, /^'\/bin\/true' /)
    assert.match(prepared.command, /--bind/)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('5) macOS seatbelt profile：read-only 不授写根，workspace-write 授根与临时区', () => {
  const root = resolve('/ws')
  const temp = resolve('/private/tmp/t')
  const readOnly = buildSeatbeltProfile('read-only', root, temp)
  assert.match(readOnly, /\(deny default\)/)
  assert.match(readOnly, /\(allow file-read\*\)/)
  assert.match(readOnly, /\(allow file-write-data /)
  assert.doesNotMatch(readOnly, /file-write\*/)
  assert.equal(readOnly.includes(`subpath ${JSON.stringify(root)}`), false)

  const write = buildSeatbeltProfile('workspace-write', root, temp)
  assert.match(write, /\(allow file-write\* /)
  assert.equal(write.includes(`subpath ${JSON.stringify(root)}`), true)
  assert.equal(write.includes(`subpath ${JSON.stringify(temp)}`), true)
})

test('6) 平台守卫：Linux/macOS provider 在错误平台构造即失败', () => {
  if (process.platform !== 'linux') {
    const ctx = new Context()
    assert.throws(
      () => new LinuxBwrapSandboxProvider(ctx, { root: tmpdir() }),
      /requires Linux/,
    )
  }
  if (process.platform !== 'darwin') {
    const ctx = new Context()
    assert.throws(
      () => new MacosSeatbeltSandboxProvider(ctx, { root: tmpdir() }),
      /requires macOS/,
    )
  }
})
