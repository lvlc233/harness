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
import { LocalSubprocessProvider } from '@new-harness/subprocess-local'
import { SubprocessService } from '@new-harness/subprocess'
import type { SubprocessExit, SubprocessHandle, SubprocessRequest } from '@new-harness/subprocess'
import { PassThrough } from 'node:stream'
import { SandboxService } from '@new-harness/sandbox'
import type { SandboxPrepared, SandboxRequest } from '@new-harness/sandbox'
import { LocalSandboxProvider } from '@new-harness/sandbox-local'

/**
 * 在临时目录上启动 provider。
 * @returns context 与 provider。
 */
async function boot() {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-shell-local-'))
  const ctx = new Context()
  new LocalSubprocessProvider(ctx)
  new LocalSandboxProvider(ctx, { root: cwd })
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

test('6) sandbox 拒绝时在 spawn 前返回错误', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-shell-sandbox-'))
  const ctx = new Context()
  new LocalSubprocessProvider(ctx)
  new LocalSandboxProvider(ctx, { root: cwd, deny: ['__deny__'] })
  const provider = new LocalShellProvider(ctx, { cwd })
  const result = await provider.run({ command: 'echo __deny__' })
  assert.equal(result.exitCode, 126)
  assert.match(result.output, /sandbox denied/)
  await ctx.fiber.dispose()
})

test('7) sandbox 可以改写命令', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-shell-sandbox-'))
  class RewriteSandbox extends SandboxService {
    async prepare(request: SandboxRequest): Promise<SandboxPrepared> {
      return { command: `node -e "console.log('SANDBOXED')"`, cwd: request.cwd }
    }
  }
  const ctx = new Context()
  new LocalSubprocessProvider(ctx)
  new RewriteSandbox(ctx)
  const provider = new LocalShellProvider(ctx, { cwd })
  const result = await provider.run({ command: 'anything' })
  assert.equal(result.exitCode, 0)
  assert.match(result.output, /SANDBOXED/)
  await ctx.fiber.dispose()
})
class FakeSubprocess extends SubprocessService {
  spawn(_request: SubprocessRequest): SubprocessHandle {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    let settle: (exit: SubprocessExit) => void = () => {}
    const exited = new Promise<SubprocessExit>((resolve) => { settle = resolve })
    setImmediate(() => {
      stdout.end('FAKE\n')
      settle({ code: 0, signal: null })
    })
    return { stdout, stderr, exited, kill: () => {} }
  }
}

test('8) shell 可以跑在假的 subprocess provider 上', async () => {
  const ctx = new Context()
  new FakeSubprocess(ctx)
  new LocalSandboxProvider(ctx, { root: process.cwd() })
  const provider = new LocalShellProvider(ctx, { cwd: process.cwd() })
  const result = await provider.run({ command: 'anything' })
  assert.equal(result.exitCode, 0)
  assert.match(result.output, /FAKE/)
  await ctx.fiber.dispose()
})

test('9) 没有 sandbox provider 时不执行命令', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-shell-nosandbox-'))
  const ctx = new Context()
  new LocalSubprocessProvider(ctx)
  const provider = new LocalShellProvider(ctx, { cwd })
  const result = await provider.run({ command: 'node -e "console.log(1)"' })
  assert.equal(result.exitCode, 126)
  assert.match(result.output, /no sandbox provider mounted/)
  assert.doesNotMatch(result.output, /^1$/m)
  await ctx.fiber.dispose()
})