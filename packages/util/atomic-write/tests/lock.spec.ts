/**
 * 跨进程锁的契约测试：两个真实子进程串行、超时、已退出 PID 接管、
 * 损坏记录不误删、父目录缺失与锁内异常仍释放。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withFileLock } from '../src/index.ts'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..', '..', '..')
const tsxCli = join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const childEntry = join(here, 'lock-child.ts')

/** 子进程结果。 */
interface ChildResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/**
 * 用 tsx 启动一个真实子进程。
 * @param args - 子进程参数。
 * @returns 退出码与输出。
 */
function runChild(args: readonly string[]): Promise<ChildResult> {
  return new Promise((resolveChild, reject) => {
    const child = spawn(process.execPath, [tsxCli, childEntry, ...args], {
      cwd: repoRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { stdout += chunk })
    child.stderr.on('data', (chunk: string) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => resolveChild({ code: code ?? -1, stdout, stderr }))
  })
}

/**
 * 建一个临时目录。
 * @returns 目录路径。
 */
async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'harness-lock-'))
}

test('1) 两个真实子进程对同一文件串行读-改-写', async () => {
  const dir = await tempDir()
  const lock = join(dir, 'counter.lock-target')
  const counter = join(dir, 'counter.txt')
  const [first, second] = await Promise.all([
    runChild(['counter', lock, counter, '250']),
    runChild(['counter', lock, counter, '250']),
  ])
  assert.equal(first.code, 0, first.stderr)
  assert.equal(second.code, 0, second.stderr)
  assert.equal((await readFile(counter, 'utf8')).trim(), '2')
})

test('2) 持锁期间其他进程超时失败并给出明确错误', async () => {
  const dir = await tempDir()
  const lock = join(dir, 'held')
  let release!: () => void
  const held = new Promise<void>((resolveHeld) => { release = resolveHeld })
  const holder = withFileLock(lock, { waitMs: 5_000 }, async () => { await held })
  await new Promise((resolveWait) => setTimeout(resolveWait, 50))
  try {
    const child = await runChild(['timeout', lock, '150'])
    assert.equal(child.code, 3, child.stderr)
    assert.match(child.stdout, /TIMEOUT:file lock timeout after 150ms/)
    assert.equal((await readFile(`${lock}.lock`, 'utf8')).trim(), String(process.pid))
  } finally {
    release()
    await holder
  }
  // 释放后锁文件消失。
  await assert.rejects(() => readFile(`${lock}.lock`, 'utf8'))
})

test('3) 只接管已退出 PID 的锁', async () => {
  const dir = await tempDir()
  const lock = join(dir, 'dead-holder')
  await writeFile(`${lock}.lock`, '2147483646\n', 'utf8')
  let ran = false
  await withFileLock(lock, { waitMs: 1_000 }, async () => { ran = true })
  assert.equal(ran, true)
  await assert.rejects(() => readFile(`${lock}.lock`, 'utf8'))
})

test('4) 损坏的锁记录不接管：等待超时且保留文件', async () => {
  const dir = await tempDir()
  const lock = join(dir, 'corrupt')
  await writeFile(`${lock}.lock`, 'not-a-pid\n', 'utf8')
  await assert.rejects(
    () => withFileLock(lock, { waitMs: 120 }, async () => {}),
    /file lock timeout/,
  )
  assert.equal(await readFile(`${lock}.lock`, 'utf8'), 'not-a-pid\n')
})

test('5) 父目录缺失时在操作前失败；锁内抛错仍释放锁', async () => {
  const dir = await tempDir()
  await assert.rejects(
    () => withFileLock(join(dir, 'missing', 'file'), {}, async () => {}),
    /parent directory does not exist/,
  )
  const lock = join(dir, 'throw')
  await assert.rejects(
    () => withFileLock(lock, { waitMs: 1_000 }, async () => { throw new Error('inside') }),
    /inside/,
  )
  await assert.rejects(() => readFile(`${lock}.lock`, 'utf8'))
})
