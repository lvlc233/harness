import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CapabilityLoadError } from '@new-harness/capability-runtime'
import { startHostd } from '../src/hostd.ts'
import type { Hostd } from '../src/hostd.ts'

/**
 * 造一个临时 home + cwd。
 * @param prefix - 目录前缀。
 * @returns 两个目录。
 */
async function makeDirs(prefix: string): Promise<{ home: string; cwd: string }> {
  return {
    home: await mkdtemp(join(tmpdir(), `${prefix}-home-`)),
    cwd: await mkdtemp(join(tmpdir(), `${prefix}-cwd-`)),
  }
}

/**
 * 发一个 JSON 请求。
 * @param base - 根地址。
 * @param path - 路径。
 * @param init - 方法/请求体。
 * @returns 状态码与 JSON。
 */
async function call(base: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: any }> {
  const response = await fetch(base + path, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    ...(init.body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.body) }),
  })
  const text = await response.text()
  let body: any
  try { body = text === '' ? undefined : JSON.parse(text) } catch { body = text }
  return { status: response.status, body }
}

/**
 * 延迟。
 * @param ms - 毫秒。
 */
async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

test('two writers register, renew and release; conflicts fail loudly', async () => {
  const { home, cwd } = await makeDirs('hostd-lease')
  let host: Hostd | undefined
  try {
    host = await startHostd({ port: 0, home, cwd })
    const base = host.url

    const first = await call(base, '/api/home/writers/register', { body: { id: 'tui-a', pid: process.pid, holder: 'tui' } })
    assert.equal(first.status, 200)
    assert.equal(first.body.writer.id, 'tui-a')
    assert.equal(first.body.frozen, false)
    const second = await call(base, '/api/home/writers/register', { body: { id: 'cli-b', pid: process.pid, holder: 'cli', recordId: 'session-x' } })
    assert.equal(second.status, 200)
    assert.equal(second.body.writer.recordId, 'session-x')

    const listed = await call(base, '/api/home/writers')
    assert.deepEqual(listed.body.writers.map((writer: { id: string }) => writer.id).sort(), ['cli-b', 'tui-a'])

    // 同一 id 由另一个存活 pid 登记：冲突，不抢占。
    const conflict = await call(base, '/api/home/writers/register', {
      body: { id: 'tui-a', pid: 999_999, holder: 'tui' },
    })
    assert.equal(conflict.status, 409)
    assert.equal(conflict.body.error.code, 'writer-conflict')

    // 续租：同 id 同 pid 刷新 heartbeat，startedAt 不变。
    const renewed = await call(base, '/api/home/writers/register', { body: { id: 'tui-a', pid: process.pid, holder: 'tui' } })
    assert.equal(renewed.status, 200)
    assert.equal(renewed.body.writer.startedAt, first.body.writer.startedAt)
    assert.ok(renewed.body.writer.heartbeatAt >= first.body.writer.heartbeatAt)

    const released = await call(base, '/api/home/writers/release', { body: { id: 'tui-a' } })
    assert.equal(released.status, 200)
    assert.equal(released.body.released, true)
    const missing = await call(base, '/api/home/writers/release', { body: { id: 'tui-a' } })
    assert.equal(missing.status, 404)
    assert.equal(missing.body.error.code, 'writer-unknown')

    // home.lock 是 hostd 自己的 pid。
    const lock = JSON.parse(await readFile(join(home, 'home.lock'), 'utf8')) as { pid: number; holder: string }
    assert.equal(lock.pid, process.pid)
    assert.equal(lock.holder, 'hostd')
  } finally {
    await host?.close()
  }
})

test('crashed writers are reclaimed by pid and by TTL', async () => {
  const { home, cwd } = await makeDirs('hostd-lease-reap')
  let host: Hostd | undefined
  try {
    host = await startHostd({ port: 0, home, cwd })
    const base = host.url
    // 死 pid：进程不在，状态查询直接回收，不要求等 TTL。
    const ghost = await call(base, '/api/home/writers/register', {
      body: { id: 'cli-ghost', pid: 999_999, holder: 'cli', ttlMs: 60_000 },
    })
    assert.equal(ghost.status, 200)
    // 活 pid 但 TTL 很短：心跳过期后回收。
    const shortLived = await call(base, '/api/home/writers/register', {
      // TTL 要长到足以让「刚登记时仍有效」的断言成立，再等它过期。
      body: { id: 'cli-short', pid: process.pid, holder: 'cli', ttlMs: 600 },
    })
    assert.equal(shortLived.status, 200)
    const alive = await call(base, '/api/home/status')
    const reasons = (alive.body.reclaimed as { id: string; reason: string }[]).map((row) => `${row.id}:${row.reason}`)
    assert.ok(reasons.includes('cli-ghost:process-gone'))
    assert.deepEqual(alive.body.writers.map((writer: { id: string }) => writer.id), ['cli-short'])

    await delay(800)
    const later = await call(base, '/api/home/status')
    assert.deepEqual(later.body.writers, [])
    const expired = (later.body.reclaimed as { id: string; reason: string }[]).map((row) => `${row.id}:${row.reason}`)
    assert.ok(expired.includes('cli-short:ttl-expired'))
  } finally {
    await host?.close()
  }
})

test('freeze waits for a writer release, blocks new writes, and can be unfrozen', async () => {
  const { home, cwd } = await makeDirs('hostd-lease-freeze')
  let host: Hostd | undefined
  try {
    host = await startHostd({ port: 0, home, cwd })
    const base = host.url
    await call(base, '/api/home/writers/register', { body: { id: 'tui-a', pid: process.pid, holder: 'tui' } })

    // freeze 在等 writer 释放；期间写被 409 home-freezing 拒绝。
    const freeze = call(base, '/api/home/freeze', { body: { timeoutMs: 3_000 } })
    await delay(250)
    const during = await call(base, '/api/capability/attach', { body: { holderId: 'studio:x' } })
    assert.equal(during.status, 409)
    assert.equal(during.body.error.code, 'home-freezing')

    await call(base, '/api/home/writers/release', { body: { id: 'tui-a' } })
    const frozen = await freeze
    assert.equal(frozen.status, 200)
    assert.equal(frozen.body.frozen, true)
    assert.equal(frozen.body.freezeEpoch, 1)
    assert.ok(frozen.body.waitedMs >= 200)

    // frozen 期间任何写都被 409 home-frozen 拒绝；状态查询仍然可用。
    const write = await call(base, '/api/capability/attach', { body: { holderId: 'studio:x' } })
    assert.equal(write.status, 409)
    assert.equal(write.body.error.code, 'home-frozen')
    const status = await call(base, '/api/home/status')
    assert.equal(status.status, 200)
    assert.equal(status.body.frozen, true)

    const again = await call(base, '/api/home/freeze', { body: {} })
    assert.equal(again.status, 409)
    assert.equal(again.body.error.code, 'already-frozen')

    const unfrozen = await call(base, '/api/home/unfreeze', { body: {} })
    assert.equal(unfrozen.status, 200)
    const after = await call(base, '/api/capability/attach', { body: { holderId: 'studio:x' } })
    assert.equal(after.status, 200)
    const unfreezeAgain = await call(base, '/api/home/unfreeze', { body: {} })
    assert.equal(unfreezeAgain.status, 409)
    assert.equal(unfreezeAgain.body.error.code, 'not-frozen')
  } finally {
    await host?.close()
  }
})

test('freeze times out when a writer never releases, without freezing the home', async () => {
  const { home, cwd } = await makeDirs('hostd-lease-timeout')
  let host: Hostd | undefined
  try {
    host = await startHostd({ port: 0, home, cwd })
    const base = host.url
    await call(base, '/api/home/writers/register', { body: { id: 'cli-c', pid: process.pid, holder: 'cli' } })
    const failed = await call(base, '/api/home/freeze', { body: { timeoutMs: 150 } })
    assert.equal(failed.status, 409)
    assert.equal(failed.body.error.code, 'freeze-timeout')
    assert.match(failed.body.error.message, /cli-c/)
    const status = await call(base, '/api/home/status')
    assert.equal(status.body.frozen, false)
    assert.equal(status.body.freezing, false)
    // 失败后仍可再次 freeze（不是卡在 freezing）。
    const retry = await call(base, '/api/home/freeze', { body: { timeoutMs: 120 } })
    assert.equal(retry.status, 409)
    assert.equal(retry.body.error.code, 'freeze-timeout')
  } finally {
    await host?.close()
  }
})

test('修复坏能力清单后同一进程可立即重启同一 home，状态中保留加载警告', async (t) => {
  const { home, cwd } = await makeDirs('hostd-capability-load')
  t.after(async () => {
    await rm(home, { recursive: true, force: true })
    await rm(cwd, { recursive: true, force: true })
  })
  const root = join(home, 'capabilities')
  const dir = join(root, 'probe')
  const manifest = join(dir, 'manifest.json')
  const stray = join(root, 'notes.txt')
  await mkdir(dir, { recursive: true })
  await writeFile(stray, 'notes')
  await writeFile(join(dir, 'server.mjs'), "export const actions = { 'test.probe.read': async () => ({ receipt: 'ok' }) }")
  await writeFile(manifest, '{')
  const start = () => startHostd({ port: 0, home, cwd })
  await assert.rejects(start, (error: unknown) =>
    error instanceof CapabilityLoadError && error.code === 'manifest-invalid' && error.dir === dir,
  )

  await writeFile(manifest, JSON.stringify({
    id: 'test.probe', version: '1.0.0', capabilityApi: 1, title: 'Probe', description: 'Probe', permissions: [],
    actions: [{
      id: 'test.probe.read', title: 'Read', description: 'Read', examples: [],
      input: { type: 'object', properties: {} }, authority: ['user'], confirmation: 'none', effects: ['read'],
    }],
  }))
  const host = await start()
  try {
    const { status, body } = await call(host.url, '/api/capability/state')
    assert.equal(status, 200)
    assert.ok(body.catalog.some((entry: { id: string }) => entry.id === 'test.probe'))
    assert.ok(body.warnings.some((warning: { code: string; path: string }) =>
      warning.code === 'ignored-entry' && warning.path === stray,
    ))
  } finally {
    await host.close()
  }
})

test('a second hostd on the same home is refused; a broken lease file fails status', async () => {
  const { home, cwd } = await makeDirs('hostd-lease-lock')
  let host: Hostd | undefined
  try {
    host = await startHostd({ port: 0, home, cwd })
    await assert.rejects(
      () => startHostd({ port: 0, home, cwd }),
      /already owned by hostd pid/,
    )
    await writeFile(join(home, 'writers', 'broken.json'), '{not json', 'utf8')
    const status = await call(host.url, '/api/home/status')
    assert.equal(status.status, 400)
    assert.equal(status.body.error.code, 'invalid-lease')
    // 修掉坏租约文件后，同一个 home 才能继续被读取。
    await unlink(join(home, 'writers', 'broken.json'))
  } finally {
    await host?.close()
  }
  // 关闭后 home.lock 释放，另一个 hostd 可以接管同一个 home。
  const second = await startHostd({ port: 0, home, cwd })
  try {
    assert.equal((await call(second.url, '/api/home/status')).status, 200)
  } finally {
    await second.close()
  }
})
