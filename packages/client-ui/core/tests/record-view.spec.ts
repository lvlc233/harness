import assert from 'node:assert/strict'
import { test } from 'node:test'

test('插件读记录视图沿用 Studio 的鉴权，查询参数和会话头都指向所选记录', async (t) => {
  Object.defineProperty(globalThis, 'location', { value: { search: '?token=studio-test' }, configurable: true })
  const { readRecordView } = await import('@new-harness/client-ui-core/harness-runtime')
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    assert.equal(headers.get('authorization'), 'Bearer studio-test')
    assert.equal(headers.get('x-session-id'), 'chosen')
    assert.equal(path, '/api/record-views/context-audit?sessionId=chosen')
    return Response.json({ sessionId: 'chosen' })
  })
  assert.deepEqual(await readRecordView('chosen', 'context-audit'), { sessionId: 'chosen' })
})
