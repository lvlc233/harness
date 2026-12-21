import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'

const scope = globalThis as unknown as Record<string, unknown>
scope.location ??= { search: '' }
scope.window ??= { addEventListener() {}, setTimeout, clearTimeout }
scope.localStorage ??= { getItem: () => null, setItem() {} }

const { useUIStore } = await import('@new-harness/client-ui-core/store')
const { readRun } = await import('@new-harness/client-ui-core/harness-runtime')
const state = useUIStore.getState
const first = { id: 'one', preview: '第一条', mode: 'react', updatedAt: 20 }
const second = { id: 'two', title: '第二条', mode: 'chat', updatedAt: 10 }
const broken = { id: 'broken', updatedAt: 5, error: 'invalid event at line 4' }

/** 只模拟 HTTP 边界，目录、按需读历史、运行记录和删除均走真实客户端。 */
async function connect(t: TestContext) {
  useUIStore.setState(useUIStore.getInitialState(), true)
  const requests: { path: string; method: string; body?: string; sessionId: string | null }[] = []
  const host = {
    list: (): Response | Promise<Response> => Response.json({ sessions: [first, second, broken] }),
    remove: () => Response.json({ sessionId: first.id, deleted: true }),
  }
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    const method = init.method ?? 'GET'
    requests.push({ path, method, body: init.body as string, sessionId: new Headers(init.headers).get('x-session-id') })
    switch (path) {
      case '/api/status':
        return Response.json({ schemaVersion: 1, sessionId: first.id, cwd: '/work', model: 'm', accepting: true, closing: false })
      case '/api/models': return Response.json({ default: { model: 'm', provider: 'p' } })
      case '/api/modes': return Response.json({ modes: [] })
      case '/api/tree': return Response.json({ entries: [], truncated: false })
      case '/api/sessions': return method === 'DELETE' ? Response.json({ removed: 3, sessionId: 'fresh' }) : host.list()
      case '/api/session/delete': return host.remove()
      case '/api/history':
        return Response.json({ turns: [{
          turn: 1, input: '第一条', events: [{ seq: 0, time: 10, type: 'user/message', data: { content: '第一条' } }],
        }] })
      default: throw new Error(path)
    }
  })
  await state().connectHarness()
  return { host, requests }
}

test('首屏只取完整摘要，包含未打开和损坏的记录。刷新更新目录，不重读正文或丢失运行', async (t) => {
  const { host, requests } = await connect(t)
  assert.deepEqual(state().sessions.map((row) => row.id), ['one', 'two', 'broken'])
  assert.equal(state().sessions[2]?.loadError, broken.error)
  assert.equal(requests.some((request) => request.path === '/api/history'), false)
  const active = { ...state().sessions[0]!, status: 'running' as const, messages: [{ kind: 'user' as const, id: 'msg', ts: 10, text: '第一条' }] }
  useUIStore.setState({ sessions: [active, ...state().sessions.slice(1)], activeSessionId: active.id })
  requests.length = 0
  host.list = () => Response.json({ sessions: [{ ...second, id: 'fork', updatedAt: 30 }, { ...first, title: '新标题' }] })
  await state().refreshSessions()
  assert.deepEqual(requests.map((request) => request.path), ['/api/sessions'])
  assert.deepEqual(state().sessions.map((row) => row.id), ['fork', 'one'])
  assert.equal(state().activeSessionId, first.id)
  assert.equal(state().sessions[1]?.title, '新标题')
  assert.equal(state().sessions[1]?.status, 'running')
  assert.deepEqual(state().sessions[1]?.messages, active.messages)
  host.list = () => Response.json({ sessions: [second] })
  await state().refreshSessions()
  assert.equal(state().activeSessionId, '')
  assert.deepEqual(state().sessions.map((row) => row.id), ['two'])
})

test('删除只认目标 id 的成功回执。宿主拒绝和错误回执都不移除行', async (t) => {
  const { host, requests } = await connect(t)
  useUIStore.setState({ activeSessionId: first.id })
  for (const status of [404, 409]) {
    host.remove = () => Response.json({ error: 'host error ' + status }, { status })
    await assert.rejects(state().deleteSession(second.id), { message: 'host error ' + status })
  }
  for (const receipt of [{ sessionId: first.id, deleted: true }, { sessionId: second.id, deleted: false }]) {
    host.remove = () => Response.json(receipt)
    await assert.rejects(state().deleteSession(second.id))
  }
  assert.equal(state().sessions.length, 3)
  host.remove = () => Response.json({ sessionId: second.id, deleted: true })
  host.list = () => Response.json({ sessions: [first, broken] })
  await state().deleteSession(second.id)
  assert.equal(state().activeSessionId, first.id)
  assert.deepEqual(state().sessions.map((row) => row.id), ['one', 'broken'])
  assert.equal(requests.at(-2)?.method, 'POST')
  assert.equal(requests.at(-2)?.path, '/api/session/delete')
  assert.deepEqual(JSON.parse(requests.at(-2)!.body!), { sessionId: second.id })
  assert.equal(requests.at(-1)?.sessionId, first.id)
})

test('删除当前会话清理正文和请求头。迟到的旧目录不能复活会话，刷新失败与删除成功分开报告', async (t) => {
  const { host, requests } = await connect(t)
  const opened = new Promise<void>((resolve) => {
    const unsubscribe = useUIStore.subscribe((next) => {
      if (next.activeSessionId !== first.id) return
      unsubscribe()
      resolve()
    })
  })
  state().setActiveSession(first.id)
  await opened
  const runId = state().sessions[0]!.runId!
  assert.ok(await readRun(runId))
  assert.ok(state().activityBySession[first.id])
  let resolveOld!: (response: Response) => void
  host.list = () => new Promise<Response>((resolve) => { resolveOld = resolve })
  const old = state().refreshSessions()
  host.list = () => Response.json({ error: 'directory unavailable' }, { status: 500 })
  await state().deleteSession(first.id)
  resolveOld(Response.json({ sessions: [first, second, broken] }))
  await old
  assert.equal(state().activeSessionId, '')
  assert.equal(state().sessionsError, 'directory unavailable')
  assert.deepEqual(state().sessions.map((row) => row.id), ['two', 'broken'])
  assert.equal(state().activityBySession[first.id], undefined)
  await assert.rejects(readRun(runId))
  assert.equal(requests.at(-1)?.sessionId, null)
  assert.equal(requests.filter((request) => request.path === '/api/history').length, 1)
})

test('清空后用宿主返回的新会话寻址，目录从同一个刷新入口读取', async (t) => {
  const { host, requests } = await connect(t)
  useUIStore.setState({ activeSessionId: first.id })
  requests.length = 0
  host.list = () => Response.json({ sessions: [{ id: 'fresh', mode: 'react', updatedAt: 30 }] })
  assert.deepEqual(await state().clearAllSessions(), { removed: 3, sessionId: 'fresh' })
  assert.deepEqual(requests.map(({ path, method }) => [method, path]), [['DELETE', '/api/sessions'], ['GET', '/api/sessions']])
  assert.equal(requests.at(-1)?.sessionId, 'fresh')
  assert.equal(state().activeSessionId, '')
  assert.deepEqual(state().sessions.map((row) => row.id), ['fresh'])
})
