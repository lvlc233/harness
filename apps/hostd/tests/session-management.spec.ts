import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ProviderFactory } from '@new-harness/llm'
import { startHostd } from '../src/hostd.ts'

test('会话管理只删除已确认的 id，保留其他记录、持久化标题/置顶，并保护运行中的会话', async () => {
  const home = await mkdtemp(join(tmpdir(), 'studio-session-management-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'studio-session-management-cwd-'))
  let release!: () => void
  let entered!: () => void
  const running = new Promise<void>((resolve) => { entered = resolve })
  const gate = new Promise<void>((resolve) => { release = resolve })
  let modelCalls = 0
  const llmFactory: ProviderFactory = () => ({
    async *stream() {
      modelCalls += 1
      entered()
      await gate
      yield { type: 'text-delta', text: 'scripted test answer' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  let host: Awaited<ReturnType<typeof startHostd>> | undefined
  try {
    host = await startHostd({ port: 0, home, cwd, mode: 'chat', route: { provider: 'test', model: 'fixture' }, llmFactory })
    const call = async (path: string, method = 'GET', body?: unknown) => {
      const res = await fetch(host!.url + path, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
      const json = await res.json() as any
      return { status: res.status, body: json }
    }
    const list = async () => (await call('/api/sessions')).body.sessions as { id: string; title?: string; pinned?: boolean }[]
    const create = async () => {
      const result = await call('/api/session', 'POST', { mode: 'chat' })
      assert.equal(result.status, 200, JSON.stringify(result.body))
      return result.body.sessionId as string
    }
    const a = await create()
    const b = await create()
    const c = await create()
    const aPath = join(home, 'sessions', a + '.jsonl')
    assert.equal((await call('/api/sessions/metadata', 'PATCH', { id: a, title: '保留 A', pinned: true })).status, 200)
    const aBytes = await readFile(aPath, 'utf8')
    const invalid = await call('/api/sessions', 'DELETE', { ids: [b, '../outside'] })
    assert.equal(invalid.status, 400)
    assert.ok((await list()).some((row) => row.id === b))
    const deleted = await call('/api/sessions', 'DELETE', { ids: [b, c] })
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body))
    assert.deepEqual(deleted.body.deleted, [b, c])
    assert.deepEqual(deleted.body.failures, [])
    assert.equal(await readFile(aPath, 'utf8'), aBytes)
    assert.ok((await list()).some((row) => row.id === a && row.title === '保留 A' && row.pinned === true))
    for (const id of [b, c]) {
      assert.ok(!(await list()).some((row) => row.id === id))
      await assert.rejects(stat(join(home, 'sessions', id + '.jsonl')), { code: 'ENOENT' })
    }
    const missing = await call('/api/sessions', 'DELETE', { ids: [b] })
    assert.deepEqual(missing.body.deleted, [])
    assert.equal(missing.body.failures[0].id, b)
    // 将目标切回 A，固定 chat 避免另外的模式判定模型调用。
    assert.equal((await call('/api/session', 'POST', { sessionId: a })).status, 200)
    assert.equal((await call('/api/session/pin', 'POST', { mode: 'chat' })).status, 200)
    const chat = fetch(host.url + '/api/chat', { method: 'POST', headers: { 'content-type': 'application/json', 'x-session-id': a }, body: JSON.stringify({ message: 'fixture only' }) })
    await Promise.race([running, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('model did not start')), 7000).unref())])
    const refused = await call('/api/sessions', 'DELETE', { ids: [a] })
    assert.equal(refused.status, 409)
    assert.ok((await list()).some((row) => row.id === a))
    release()
    assert.match(await (await chat).text(), /event: done/)
    assert.equal(modelCalls, 1)
    await host.close()
    host = await startHostd({ port: 0, home, cwd, mode: 'chat', route: { provider: 'test', model: 'fixture' }, llmFactory })
    assert.ok((await list()).some((row) => row.id === a && row.title === '保留 A' && row.pinned === true))
    assert.ok(!(await list()).some((row) => [b, c].includes(row.id)))
    const allIds = (await list()).map((row) => row.id)
    const clear = await call('/api/sessions', 'DELETE', { ids: allIds })
    assert.equal(clear.status, 200, JSON.stringify(clear.body))
    assert.deepEqual(new Set(clear.body.deleted), new Set(allIds))
    assert.deepEqual(clear.body.failures, [])
    assert.ok(!(await list()).some((row) => allIds.includes(row.id)))
  } finally {
    release()
    await host?.close()
    await rm(home, { recursive: true, force: true })
    await rm(cwd, { recursive: true, force: true })
  }
})
