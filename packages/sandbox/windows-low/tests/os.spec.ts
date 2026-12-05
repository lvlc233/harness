/**
 * Windows OS 级 sandbox 的契约测试：真实 spawn 下 workspace-write 能写工作区、
 * 写外部被拒；read-only 连工作区也写不了；runner 缺失时 prepare 失败关闭。
 *
 * 断言的是真实文件系统结果，不 mock 低完整性令牌或 ACL。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { WindowsOsSandboxProvider } from '../src/index.ts'

const WINDOWS_ONLY = process.platform !== 'win32' ? 'requires Windows (icacls + low-integrity token)' : false

/** 一次真实命令的结果。 */
interface RunResult {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
}

/**
 * 用 prepared.command 真实 spawn（消费方在 Windows 上就是 shell: true）。
 * @param command - sandbox 包好的命令。
 * @param cwd - 工作目录。
 * @returns 退出结果与输出。
 */
async function run(command: string, cwd: string): Promise<RunResult> {
  const child = spawn(command, { cwd, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal }))
    child.on('error', () => resolve({ code: null, signal: null }))
  })
  return { ...exit, stdout, stderr }
}

/** 给一个目录显式打 Medium 标签，作为「工作区外」的确定性目标。 */
function markMedium(path: string): void {
  execFileSync('icacls', [path, '/setintegritylevel', 'M'], { windowsHide: true })
}

test('1) workspace-write：写工作区成功，写外部被拒（真实 spawn）', { skip: WINDOWS_ONLY }, async () => {
  const ctx = new Context()
  const root = await mkdtemp(join(tmpdir(), 'nh-os-ww-'))
  const outside = await mkdtemp(join(tmpdir(), 'nh-os-outside-'))
  markMedium(outside)
  const provider = new WindowsOsSandboxProvider(ctx, { root, access: 'workspace-write' })
  try {
    const inside = await provider.prepare({ command: 'echo INSIDE> inside.txt', cwd: root })
    assert.equal(inside.access, 'workspace-write')
    assert.equal(inside.enforcement, 'partial')
    const insideRun = await run(inside.command, root)
    assert.equal(insideRun.code, 0, `inside stderr: ${insideRun.stderr}`)
    assert.equal((await readFile(join(root, 'inside.txt'), 'utf8')).trim(), 'INSIDE')

    const target = join(outside, 'outside.txt')
    const outsidePrepared = await provider.prepare({ command: `echo OUTSIDE> "${target}"`, cwd: root })
    const outsideRun = await run(outsidePrepared.command, root)
    assert.notEqual(outsideRun.code, 0, '写工作区外必须失败')
    await assert.rejects(() => readFile(target, 'utf8'))
    assert.equal((await readdir(outside)).includes('outside.txt'), false)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('2) read-only：写工作区也失败（真实 spawn）', { skip: WINDOWS_ONLY }, async () => {
  const ctx = new Context()
  const root = await mkdtemp(join(tmpdir(), 'nh-os-ro-'))
  const provider = new WindowsOsSandboxProvider(ctx, { root, access: 'read-only' })
  try {
    const prepared = await provider.prepare({ command: 'echo BLOCKED> inside.txt', cwd: root })
    assert.equal(prepared.access, 'read-only')
    assert.equal(prepared.enforcement, 'partial')
    const result = await run(prepared.command, root)
    assert.notEqual(result.code, 0, 'read-only 写工作区必须失败')
    await assert.rejects(() => readFile(join(root, 'inside.txt'), 'utf8'))

    // 读取仍然放行：写一个文件由宿主侧完成，再在 read-only 里读出来。
    await writeFile(join(root, 'readable.txt'), 'READ', 'utf8')
    const read = await provider.prepare({ command: 'type readable.txt', cwd: root })
    const readRun = await run(read.command, root)
    assert.equal(readRun.code, 0)
    assert.match(readRun.stdout, /READ/)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('4) PATH 中没有 PowerShell/icacls 时也失败关闭', { skip: WINDOWS_ONLY }, async () => {
  const ctx = new Context()
  const root = await mkdtemp(join(tmpdir(), 'nh-os-path-'))
  const provider = new WindowsOsSandboxProvider(ctx, { root, access: 'workspace-write' })
  const savedPath = process.env.PATH
  try {
    process.env.PATH = ''
    await assert.rejects(
      () => provider.prepare({ command: 'echo nope', cwd: root }),
      /SANDBOX_UNAVAILABLE|no sandbox backend/,
    )
  } finally {
    process.env.PATH = savedPath
    await ctx.fiber.dispose()
  }
})

test('3) runner 缺失与访问级别越权都失败关闭，不 spawn', { skip: WINDOWS_ONLY }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'nh-os-fail-'))
  const unavailableCtx = new Context()
  const unavailable = new WindowsOsSandboxProvider(unavailableCtx, {
    root,
    access: 'workspace-write',
    powershell: 'definitely-missing-powershell-xyz',
  })
  try {
    await assert.rejects(
      () => unavailable.prepare({ command: 'echo nope', cwd: root }),
      /SANDBOX_UNAVAILABLE|is requested but no sandbox backend/,
    )
  } finally {
    await unavailableCtx.fiber.dispose()
  }

  const readOnlyCtx = new Context()
  const readOnly = new WindowsOsSandboxProvider(readOnlyCtx, { root, access: 'read-only' })
  try {
    await assert.rejects(
      () => readOnly.prepare({ command: 'echo nope', cwd: root, access: 'workspace-write' }),
      /cannot widen a single call/,
    )
    await assert.rejects(
      () => readOnly.prepare({ command: 'echo nope', cwd: root, access: 'danger-full-access' }),
      /no sandbox backend/,
    )
  } finally {
    await readOnlyCtx.fiber.dispose()
  }
})
