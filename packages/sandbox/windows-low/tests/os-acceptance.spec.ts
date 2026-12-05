import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir, homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { Context } from 'cordis'
import { WindowsOsSandboxProvider } from '@new-harness/sandbox-windows-low'
import {
  buildSeatbeltProfile,
  bwrapArguments,
  LinuxBwrapSandboxProvider,
  MacosSeatbeltSandboxProvider,
  UnavailableSandboxProvider,
} from '@new-harness/sandbox-local'

const isWindows = process.platform === 'win32'

interface RunResult {
  status: number | null
  stdout: string
  stderr: string
}

/**
 * 用真实 shell 执行 provider 返回的命令，不 mock 进程。
 * @param command provider 给出的完整命令行。
 * @param cwd 进程工作目录。
 * @returns 退出码与标准输出/错误。
 */
function execute(command: string, cwd: string): RunResult {
  const result = spawnSync(command, { shell: true, cwd, encoding: 'utf8', timeout: 60_000 })
  assert.equal(result.error, undefined, `spawn failed: ${String(result.error)}`)
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

/**
 * 断言 prepare 失败关闭，并核对 SANDBOX_UNAVAILABLE 错误码。
 * @param promise provider.prepare 返回的 promise。
 * @returns 解析后的错误对象。
 */
async function expectUnavailable(promise: Promise<unknown>): Promise<{ code?: string; message?: string }> {
  let captured: { code?: string; message?: string } = {}
  await assert.rejects(promise, (error: unknown) => {
    captured = error as { code?: string; message?: string }
    assert.equal(captured.code, 'SANDBOX_UNAVAILABLE')
    return true
  })
  return captured
}

/**
 * 建一个独立临时工作目录。
 * @param prefix mkdtemp 前缀。
 * @returns 目录绝对路径。
 */
async function makeRoot(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix))
}

test('workspace-write allows a workspace write and denies an outside absolute write', { skip: !isWindows }, async () => {
  const root = await makeRoot('os-acceptance-ws-')
  const outside = join(tmpdir(), `os-acceptance-outside-${randomUUID()}.txt`)
  const ctx = new Context()
  try {
    const provider = new WindowsOsSandboxProvider(ctx, { root, access: 'workspace-write' })
    const insideCall = await provider.prepare({ command: 'echo hello>inside.txt', cwd: root })
    assert.equal(insideCall.access, 'workspace-write')
    assert.equal(insideCall.enforcement, 'partial')
    const insideRun = execute(insideCall.command, insideCall.cwd)
    assert.equal(insideRun.status, 0, insideRun.stderr)
    assert.equal((await readFile(join(root, 'inside.txt'), 'utf8')).trim(), 'hello')

    const outsideCall = await provider.prepare({
      command: `echo nope>"${outside}"`,
      cwd: root,
    })
    const outsideRun = execute(outsideCall.command, outsideCall.cwd)
    assert.notEqual(outsideRun.status, 0)
    assert.equal(existsSync(outside), false)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
    await rm(outside, { force: true })
  }
})

test('read-only denies a workspace write but still reads an existing file', { skip: !isWindows }, async () => {
  const root = await makeRoot('os-acceptance-ro-')
  const ctx = new Context()
  try {
    await writeFile(join(root, 'readme.txt'), 'readable-content', 'utf8')
    const provider = new WindowsOsSandboxProvider(ctx, { root, access: 'read-only' })

    const writeCall = await provider.prepare({ command: 'echo blocked>blocked.txt', cwd: root })
    assert.equal(writeCall.access, 'read-only')
    assert.equal(writeCall.enforcement, 'partial')
    const writeRun = execute(writeCall.command, writeCall.cwd)
    assert.notEqual(writeRun.status, 0)
    assert.equal(existsSync(join(root, 'blocked.txt')), false)

    const readCall = await provider.prepare({ command: 'type readme.txt', cwd: root })
    const readRun = execute(readCall.command, readCall.cwd)
    assert.equal(readRun.status, 0, readRun.stderr)
    assert.equal(readRun.stdout.trim(), 'readable-content')
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('a missing PowerShell fails closed before any command runs', { skip: !isWindows }, async () => {
  const root = await makeRoot('os-acceptance-missing-ps-')
  const ctx = new Context()
  const pathCtx = new Context()
  const savedPath = process.env.PATH
  try {
    const provider = new WindowsOsSandboxProvider(ctx, {
      root,
      access: 'workspace-write',
      powershell: join(root, 'no-such-powershell.exe'),
    })
    const error = await expectUnavailable(
      provider.prepare({ command: 'echo never>never.txt', cwd: root }),
    )
    assert.match(String(error.message), /Windows sandbox runner/)
    assert.equal(existsSync(join(root, 'never.txt')), false)

    // PATH 清空时同样必须在探测阶段失败关闭，不能退化成不受限执行。
    process.env.PATH = ''
    process.env.Path = ''
    const pathProvider = new WindowsOsSandboxProvider(pathCtx, {
      root,
      access: 'workspace-write',
    })
    await expectUnavailable(
      pathProvider.prepare({ command: 'echo never>path-never.txt', cwd: root }),
    )
    assert.equal(existsSync(join(root, 'path-never.txt')), false)
  } finally {
    process.env.PATH = savedPath ?? ''
    process.env.Path = savedPath ?? ''
    await ctx.fiber.dispose()
    await pathCtx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('reports partial enforcement and the requested access', { skip: !isWindows }, async () => {
  const workspaceRoot = await makeRoot('os-acceptance-access-ws-')
  const readOnlyRoot = await makeRoot('os-acceptance-access-ro-')
  const workspaceCtx = new Context()
  const readOnlyCtx = new Context()
  try {
    const workspaceProvider = new WindowsOsSandboxProvider(workspaceCtx, {
      root: workspaceRoot,
      access: 'workspace-write',
    })
    const workspaceCall = await workspaceProvider.prepare({
      command: 'echo ok',
      cwd: workspaceRoot,
      access: 'workspace-write',
    })
    assert.equal(workspaceCall.enforcement, 'partial')
    assert.equal(workspaceCall.access, 'workspace-write')

    const readOnlyProvider = new WindowsOsSandboxProvider(readOnlyCtx, {
      root: readOnlyRoot,
      access: 'workspace-write',
    })
    const readOnlyCall = await readOnlyProvider.prepare({
      command: 'echo ok',
      cwd: readOnlyRoot,
      access: 'read-only',
    })
    assert.equal(readOnlyCall.enforcement, 'partial')
    assert.equal(readOnlyCall.access, 'read-only')
  } finally {
    await workspaceCtx.fiber.dispose()
    await readOnlyCtx.fiber.dispose()
    await rm(workspaceRoot, { recursive: true, force: true })
    await rm(readOnlyRoot, { recursive: true, force: true })
  }
})

test('a read-only provider refuses a workspace-write request without running it', { skip: !isWindows }, async () => {
  const root = await makeRoot('os-acceptance-escalate-')
  const ctx = new Context()
  try {
    const provider = new WindowsOsSandboxProvider(ctx, { root, access: 'read-only' })
    await expectUnavailable(
      provider.prepare({ command: 'echo never>escalated.txt', cwd: root, access: 'workspace-write' }),
    )
    assert.equal(existsSync(join(root, 'escalated.txt')), false)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('bwrap arguments bind the workspace only for workspace-write', () => {
  const root = resolve('bwrap-root')
  const cwd = resolve('bwrap-root', 'sub')
  const workspace = bwrapArguments('workspace-write', root, cwd, 'echo hi')
  const readOnly = bwrapArguments('read-only', root, cwd, 'echo hi')

  assert.ok(workspace.includes('--ro-bind'))
  assert.ok(workspace.includes('--tmpfs'))
  assert.equal(workspace.filter((arg) => arg === root).length, 2)
  assert.equal(workspace.filter((arg) => arg === '--bind').length, 1)
  assert.deepEqual(workspace.slice(-3), ['/bin/sh', '-c', 'echo hi'])

  assert.ok(readOnly.includes('--ro-bind'))
  assert.equal(readOnly.filter((arg) => arg === '--bind').length, 0)
  assert.equal(readOnly.filter((arg) => arg === '--tmpfs').length, 0)
  assert.deepEqual(readOnly.slice(-3), ['/bin/sh', '-c', 'echo hi'])
})

test('the Seatbelt profile allows workspace writes only for workspace-write', () => {
  const root = resolve('seatbelt-root')
  const temp = resolve('seatbelt-temp')
  const workspace = buildSeatbeltProfile('workspace-write', root, temp)
  const readOnly = buildSeatbeltProfile('read-only', root, temp)
  // Seatbelt 的 Scheme 字符串里反斜杠要写成两个。
  const schemePath = (value: string): string => value.replace(/\\/g, '\\\\')

  assert.match(workspace, /^\(version 1\)/)
  assert.match(workspace, /\(deny default\)/)
  assert.ok(workspace.includes(`(subpath "${schemePath(root)}")`))
  assert.ok(workspace.includes(`(subpath "${schemePath(temp)}")`))
  assert.ok(workspace.includes('(allow file-write*'))

  assert.match(readOnly, /\(deny default\)/)
  assert.ok(readOnly.includes('(allow file-write-data'))
  assert.equal(readOnly.includes('(allow file-write*'), false)
})

test('UnavailableSandboxProvider fails closed on every platform', async () => {
  const ctx = new Context()
  const root = resolve('unavailable-root')
  try {
    const provider = new UnavailableSandboxProvider(ctx, root)
    await expectUnavailable(provider.prepare({ command: 'echo hi', cwd: root }))
  } finally {
    await ctx.fiber.dispose()
  }
})

const bwrapInstalled = process.platform === 'linux'
  && spawnSync('bwrap', ['--version'], { encoding: 'utf8' }).status === 0
const linuxSkip = process.platform !== 'linux'
  ? 'requires linux'
  : bwrapInstalled ? false : 'bwrap is not installed'

test('linux bwrap confines real writes', { skip: linuxSkip }, async () => {
  const root = await makeRoot('os-acceptance-bwrap-')
  const outside = join(homedir(), `bwrap-outside-${randomUUID()}.txt`)
  const ctx = new Context()
  try {
    const provider = new LinuxBwrapSandboxProvider(ctx, { root, access: 'workspace-write' })
    const insideCall = await provider.prepare({ command: 'echo hello > inside.txt', cwd: root })
    const insideRun = execute(insideCall.command, insideCall.cwd)
    assert.equal(insideRun.status, 0, insideRun.stderr)
    assert.equal((await readFile(join(root, 'inside.txt'), 'utf8')).trim(), 'hello')

    const outsideCall = await provider.prepare({
      command: `echo nope > "${outside}"`,
      cwd: root,
    })
    const outsideRun = execute(outsideCall.command, outsideCall.cwd)
    assert.notEqual(outsideRun.status, 0)
    assert.equal(existsSync(outside), false)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
    await rm(outside, { force: true })
  }
})

test('macOS seatbelt confines real writes', { skip: process.platform !== 'darwin' ? 'requires macOS' : false }, async () => {
  const root = await makeRoot('os-acceptance-seatbelt-')
  const outside = join(homedir(), `seatbelt-outside-${randomUUID()}.txt`)
  const ctx = new Context()
  try {
    const provider = new MacosSeatbeltSandboxProvider(ctx, { root, access: 'workspace-write' })
    const insideCall = await provider.prepare({ command: 'echo hello > inside.txt', cwd: root })
    const insideRun = execute(insideCall.command, insideCall.cwd)
    assert.equal(insideRun.status, 0, insideRun.stderr)
    assert.equal((await readFile(join(root, 'inside.txt'), 'utf8')).trim(), 'hello')

    const outsideCall = await provider.prepare({
      command: `echo nope > "${outside}"`,
      cwd: root,
    })
    const outsideRun = execute(outsideCall.command, outsideCall.cwd)
    assert.notEqual(outsideRun.status, 0)
    assert.equal(existsSync(outside), false)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
    await rm(outside, { force: true })
  }
})
