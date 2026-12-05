import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, readdir, symlink, lstat, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { withFileLock, writeFileAtomic } from '@new-harness/atomic-write'

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))

interface ChildResult {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}

function runNode(script: string, env: Record<string, string>, timeoutMs = 30_000): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', reject)
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }))
  })
}

async function waitForLine(file: string, line: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const content = await readFile(file, 'utf8').catch(() => '')
    if (content.split('\n').includes(line)) return
    await sleep(25)
  }
  throw new Error(`timed out waiting for ${JSON.stringify(line)} in ${file}`)
}

function findDeadPid(): number {
  for (let pid = 999_999; pid < 1_000_100; pid++) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return pid
    }
  }
  throw new Error('could not find a dead pid to plant in a stale lock')
}

const lockChildScript = String.raw`
import { appendFileSync } from 'node:fs'
import { withFileLock } from '@new-harness/atomic-write'

const id = process.env.ID
const hold = Number(process.env.HOLD)
const wait = Number(process.env.WAIT)

try {
  await withFileLock(process.env.TARGET, { waitMs: wait }, async () => {
    appendFileSync(process.env.LOG, 'enter ' + id + '\n')
    await new Promise((resolve) => setTimeout(resolve, hold))
    appendFileSync(process.env.LOG, 'exit ' + id + '\n')
  })
  console.log('done ' + id)
} catch (error) {
  console.error('error ' + id + ': ' + error.message)
  process.exitCode = 2
}
`

test('writeFileAtomic replaces the target and creates missing parents without temp leftovers', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'v8-atomic-replace-'))
  try {
    const file = path.join(dir, 'payload.txt')
    await writeFile(file, 'old-content', 'utf8')

    await writeFileAtomic(file, 'new-content', { permissions: 0o644 })

    assert.equal(await readFile(file, 'utf8'), 'new-content')
    assert.deepEqual((await readdir(dir)).sort(), ['payload.txt'], 'the same-directory temp file must be gone after success')

    const nested = path.join(dir, 'a', 'b', 'deep.txt')
    await writeFileAtomic(nested, 'nested-content', { permissions: 0o600 })
    assert.equal(await readFile(nested, 'utf8'), 'nested-content')
    assert.deepEqual((await readdir(dir)).sort(), ['a', 'payload.txt'])

    await assert.rejects(writeFileAtomic(file, 'x', { permissions: 0o1000 }), /permissions must be an integer between 0 and 0o777/)
    await assert.rejects(writeFileAtomic(file, 'x', { permissions: -1 }), /permissions must be an integer between 0 and 0o777/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('concurrent readers only ever see the old file or the complete new file', { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'v8-atomic-visibility-'))
  try {
    const file = path.join(dir, 'live.txt')
    const oldContent = 'A'.repeat(64 * 1024)
    const newContent = 'B'.repeat(64 * 1024)
    await writeFile(file, oldContent, 'utf8')

    const writer = runNode(
      String.raw`
import { writeFileAtomic } from '@new-harness/atomic-write'
const file = process.env.FILE
const oldContent = 'A'.repeat(64 * 1024)
const newContent = 'B'.repeat(64 * 1024)
for (let i = 0; i < 10; i++) {
  await writeFileAtomic(file, i % 2 === 0 ? oldContent : newContent, { permissions: 0o644 })
  console.log('write ' + i)
}
`,
      { FILE: file },
    )

    const observed: string[] = []
    let writing = true
    void writer.then(() => {
      writing = false
    })
    while (writing) {
      const text = await readFile(file, 'utf8')
      observed.push(text)
      // Pace the reads: continuous open handles make Windows rename retries starve.
      await sleep(3)
    }

    const result = await writer
    assert.equal(result.code, 0, `writer exited ${String(result.code)}: ${result.stderr}`)
    assert.equal(result.signal, null)
    assert.equal(result.stderr, '')
    assert.ok(observed.length > 0, 'the reader loop must observe the file at least once')
    for (const text of observed) {
      assert.ok(
        text === oldContent || text === newContent,
        `reader observed a partial file of ${text.length} bytes`,
      )
    }
    assert.ok(observed.includes(oldContent), 'the old content must be observable')
    assert.ok(observed.includes(newContent), 'the complete new content must be observable')
    assert.equal(await readFile(file, 'utf8'), newContent)
    assert.deepEqual((await readdir(dir)).sort(), ['live.txt'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a symbolic link at the target is replaced, not followed or overwritten', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'v8-atomic-symlink-'))
  try {
    const victim = path.join(dir, 'victim.txt')
    const target = path.join(dir, 'target.txt')
    await writeFile(victim, 'victim-content', 'utf8')
    await symlink(victim, target, 'file')
    assert.equal((await lstat(target)).isSymbolicLink(), true)

    await writeFileAtomic(target, 'replacement-content', { permissions: 0o644 })

    assert.equal(await readFile(victim, 'utf8'), 'victim-content', 'the symlink target must not be written through')
    assert.equal((await lstat(target)).isSymbolicLink(), false, 'rename must replace the link itself')
    assert.equal(await readFile(target, 'utf8'), 'replacement-content')
    assert.deepEqual((await readdir(dir)).sort(), ['target.txt', 'victim.txt'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failed write cleans up its temp file and leaves the target untouched', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'v8-atomic-failure-'))
  try {
    const target = path.join(dir, 'blocked')
    await mkdir(target)
    await writeFile(path.join(target, 'keep.txt'), 'keep', 'utf8')
    const before = (await readdir(dir)).sort()

    await assert.rejects(writeFileAtomic(target, 'nope', { permissions: 0o644 }))

    assert.deepEqual((await readdir(dir)).sort(), before, 'the temp file must be removed after a failed rename')
    assert.equal((await lstat(target)).isDirectory(), true)
    assert.equal(await readFile(path.join(target, 'keep.txt'), 'utf8'), 'keep')
    assert.ok((await readdir(dir)).every((entry) => !entry.includes('.tmp-')), 'no temp file may survive a failure')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('two real child processes holding the same lock enter strictly in acquisition order', { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'v8-lock-order-'))
  try {
    const target = path.join(dir, 'state.json')
    const log = path.join(dir, 'order.log')

    const first = runNode(lockChildScript, { ID: 'A', HOLD: '700', WAIT: '5000', TARGET: target, LOG: log })
    await waitForLine(log, 'enter A')
    const second = runNode(lockChildScript, { ID: 'B', HOLD: '50', WAIT: '5000', TARGET: target, LOG: log })

    const [a, b] = await Promise.all([first, second])
    assert.equal(a.code, 0, a.stderr)
    assert.equal(b.code, 0, b.stderr)
    assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), [
      'enter A',
      'exit A',
      'enter B',
      'exit B',
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a contender times out explicitly while a live holder keeps the lock', { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'v8-lock-timeout-'))
  try {
    const target = path.join(dir, 'state.json')
    const log = path.join(dir, 'order.log')

    const holder = runNode(lockChildScript, { ID: 'H', HOLD: '10000', WAIT: '5000', TARGET: target, LOG: log })
    await waitForLine(log, 'enter H')
    const contender = await runNode(lockChildScript, { ID: 'T', HOLD: '10', WAIT: '500', TARGET: target, LOG: log })

    assert.equal(contender.code, 2)
    assert.match(contender.stderr, /file lock timeout after 500ms: .*state\.json\.lock \(held by pid \d+\)/)
    assert.doesNotMatch((await readFile(log, 'utf8')), /enter T/)

    const held = await holder
    assert.equal(held.code, 0, held.stderr)
    await assert.rejects(lstat(`${target}.lock`), /ENOENT/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a lock whose recorded pid has exited is taken over', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'v8-lock-stale-'))
  try {
    const target = path.join(dir, 'state.json')
    const lock = `${target}.lock`
    const deadPid = findDeadPid()
    await writeFile(lock, `${deadPid}\n`, 'utf8')

    const outcome = await withFileLock(target, { waitMs: 3000 }, async () => 'ran')

    assert.equal(outcome, 'ran')
    await assert.rejects(lstat(lock), /ENOENT/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('empty, corrupt and live-pid lock records are never deleted and time out', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'v8-lock-corrupt-'))
  try {
    const target = path.join(dir, 'state.json')
    const lock = `${target}.lock`
    const records = ['', 'not-a-pid\n', '12x\n', `${process.pid}\n`]

    for (const record of records) {
      await writeFile(lock, record, 'utf8')
      await assert.rejects(
        withFileLock(target, { waitMs: 250 }, async () => 'must-not-run'),
        /file lock timeout after 250ms/,
      )
      assert.equal(await readFile(lock, 'utf8'), record, `lock record ${JSON.stringify(record)} must not be removed`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a throw inside the critical section still releases the lock', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'v8-lock-release-'))
  try {
    const target = path.join(dir, 'state.json')
    await assert.rejects(
      withFileLock(target, { waitMs: 500 }, async () => {
        throw new Error('boom')
      }),
      /boom/,
    )
    assert.equal(await withFileLock(target, { waitMs: 500 }, async () => 'next'), 'next')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
