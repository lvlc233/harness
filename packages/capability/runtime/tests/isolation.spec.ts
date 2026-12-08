import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { HandlerRunError, runHandler } from '../src/executor.ts'

/** 测试用 handler：把越界尝试都变成可断言的字符串。 */
const SERVER = `
import { readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { Worker } from 'node:worker_threads'

export const actions = {
  'isolation.echo': async (ctx, args) => ({ receipt: '已回显', result: { text: args.text } }),
  'isolation.probe': async (ctx, args) => {
    const result = {}
    try { result.own = readFileSync(new URL('./data.txt', import.meta.url), 'utf8') } catch (error) { result.own = error.code }
    try { readFileSync(args.secret, 'utf8'); result.read = 'allowed' } catch (error) { result.read = error.code }
    try { writeFileSync(new URL('./written.txt', import.meta.url), 'x'); result.write = 'allowed' } catch (error) { result.write = error.code }
    try { spawnSync(process.execPath, ['-e', '0']); result.spawn = 'allowed' } catch (error) { result.spawn = error.code }
    try { new Worker('1', { eval: true }); result.worker = 'allowed' } catch (error) { result.worker = error.code }
    return { receipt: '已探测', result }
  },
  'isolation.fetch': async (ctx, args) => {
    try {
      const response = await fetch(args.url)
      return { receipt: '已连接', result: { fetch: 'allowed:' + await response.text() } }
    } catch (error) {
      return { receipt: '已探测', result: { fetch: error.cause?.code ?? error.code ?? String(error) } }
    }
  },
  'isolation.sleep': async () => {
    const start = Date.now()
    while (Date.now() - start < 30000) {}
    return { receipt: '不该返回' }
  },
}
`

/** 造一个 capability 目录，和一个带 records 的假 home。 */
async function makeFixture(): Promise<{ capDir: string; homeDir: string; secret: string }> {
  const capDir = await mkdtemp(join(tmpdir(), 'capability-isolation-'))
  const homeDir = await mkdtemp(join(tmpdir(), 'capability-home-'))
  await writeFile(join(capDir, 'server.mjs'), SERVER, 'utf8')
  await writeFile(join(capDir, 'data.txt'), 'OWN_DATA', 'utf8')
  await mkdir(join(homeDir, 'records'), { recursive: true })
  const secret = join(homeDir, 'records', 'capabilities.jsonl')
  await writeFile(secret, '{"secret":"home-records"}\n', 'utf8')
  return { capDir, homeDir, secret }
}

/** 越界访问的错误码：Windows 的 AppContainer 与 Node 权限模型给的码。 */
const DENIED = /ERR_ACCESS_DENIED|EACCES|EPERM/

test('notes.add still succeeds inside the isolation boundary', async () => {
  const notesDir = fileURLToPath(new URL('../capabilities/notes/', import.meta.url))
  const result = await runHandler({
    dir: notesDir,
    actionId: 'harness.notes.add',
    args: { text: '隔离里也能记' },
    state: { notes: [] },
    timeoutMs: 30_000,
  })
  assert.equal(result.receipt, '已记下')
  assert.equal((result.result as { note: { text: string } }).note.text, '隔离里也能记')
})

test('handler cannot read home records, spawn a child or start a worker', async () => {
  const fixture = await makeFixture()
  try {
    const result = await runHandler({
      dir: fixture.capDir,
      actionId: 'isolation.probe',
      args: { secret: fixture.secret },
      state: {},
      timeoutMs: 30_000,
    })
    const probe = result.result as Record<string, string>
    assert.equal(probe.own, 'OWN_DATA', 'the handler must still read its own capability directory')
    assert.match(probe.read, DENIED)
    assert.match(probe.write, DENIED)
    assert.match(probe.spawn, DENIED)
    assert.match(probe.worker, DENIED)
  } finally {
    await rm(fixture.capDir, { recursive: true, force: true })
    await rm(fixture.homeDir, { recursive: true, force: true })
  }
})

test('handler cannot reach a local HTTP server', {
  // 非 Windows 没有 OS 级网络隔离；Node 权限模型没有网络维度，这里如实跳过。
  skip: process.platform === 'win32' ? false : 'no OS network isolation on this platform',
}, async () => {
  const fixture = await makeFixture()
  const server = createServer((_request, response) => response.end('HOSTD_SECRET'))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address !== null && typeof address !== 'string')
  try {
    const result = await runHandler({
      dir: fixture.capDir,
      actionId: 'isolation.fetch',
      args: { url: `http://127.0.0.1:${String(address.port)}/` },
      state: {},
      timeoutMs: 30_000,
    })
    const fetch = (result.result as { fetch: string }).fetch
    assert.doesNotMatch(fetch, /allowed/)
    assert.match(fetch, /ETIMEDOUT|ECONNREFUSED|ENETUNREACH|EACCES|EPERM/)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(fixture.capDir, { recursive: true, force: true })
    await rm(fixture.homeDir, { recursive: true, force: true })
  }
})

test('timeout kills the handler and the next call still runs', async () => {
  const fixture = await makeFixture()
  try {
    const started = Date.now()
    await assert.rejects(
      runHandler({ dir: fixture.capDir, actionId: 'isolation.sleep', args: {}, state: {}, timeoutMs: 500 }),
      (error: unknown) => error instanceof HandlerRunError && error.code === 'timeout',
    )
    assert.ok(Date.now() - started < 10_000, 'timeout must not wait for the handler loop')

    const after = await runHandler({
      dir: fixture.capDir,
      actionId: 'isolation.echo',
      args: { text: '还活着' },
      state: {},
      timeoutMs: 30_000,
    })
    assert.equal(after.receipt, '已回显')
  } finally {
    await rm(fixture.capDir, { recursive: true, force: true })
    await rm(fixture.homeDir, { recursive: true, force: true })
  }
})
