/**
 * Web 宿主任务验收：POST /api/chat 里由脚本模型发起 job_start，随后只看真实 HTTP：
 * /api/jobs 的 live 行、/api/jobs/<id>/output 的按偏移读取、/api/jobs/<id>/kill、
 * 会话之间的 owner 隔离，以及重启后只剩只读历史、任务绝不重跑。
 *
 * 页面产物用临时 HARNESS_DIST（index.html 带 <div id="root"></div>），服务起在 port 0。
 */
import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startWebHost } from '@new-harness/web'
import type { WebHost } from '@new-harness/web'
import type { LlmProvider, ProviderFactory } from '@new-harness/llm'
import { withJudgeStub } from './judge-stub.ts'

type ScriptedStep = { tool?: { name: string; arguments: Record<string, unknown> }; text?: string }

type Fixture = { root: string; home: string; cwd: string }

type JobRow = {
  id: string
  kind: string
  label: string
  status: string
  owner?: string
  live: boolean
  startedAt: number
  endedAt?: number
  exitCode?: number
  detail?: string
  outputBytes?: number
  retainedBytes?: number
}

type JobsPayload = { schemaVersion: number; available: boolean; jobs: JobRow[] }

type OutputPayload = {
  id: string
  status: string
  live: boolean
  output: string
  from: number
  nextOffset: number
  lostBytes: number
  outputBytes: number
  unavailable?: boolean
  reason?: string
}

type SseEvent = { event: string; data: Record<string, unknown> }

let callSeq = 0

/** 临时 dist + 临时 home/cwd：host 必须能读到 index.html。 */
async function makeFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'web-jobs-acceptance-'))
  const dist = join(root, 'dist')
  await mkdir(dist)
  await writeFile(join(dist, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>')
  process.env.HARNESS_DIST = dist
  const home = join(root, 'home')
  const cwd = join(root, 'workspace')
  await mkdir(home)
  await mkdir(cwd)
  return { root, home, cwd }
}

function scripted(): { script: ScriptedStep[]; llmFactory: ProviderFactory } {
  const script: ScriptedStep[] = []
  const llmFactory: ProviderFactory = (): LlmProvider => ({
    async *stream() {
      const step = script.shift()
      if (step?.tool !== undefined) {
        callSeq += 1
        yield { type: 'tool-call', callId: `call-${callSeq}`, name: step.tool.name, arguments: JSON.stringify(step.tool.arguments) }
        yield { type: 'done', finishReason: 'tool-calls' }
        return
      }
      yield { type: 'text-delta', text: step?.text ?? 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  return { script, llmFactory: withJudgeStub(llmFactory) }
}

async function startHost(fixture: Fixture, llmFactory: ProviderFactory, approve?: () => Promise<boolean>): Promise<WebHost> {
  return startWebHost({
    cwd: fixture.cwd,
    home: fixture.home,
    port: 0,
    llmFactory,
    ...(approve === undefined ? {} : { approve }),
  })
}

type Api = (method: string, path: string, body?: unknown, sessionId?: string) => Promise<{ status: number; text: string; json: unknown }>

function client(host: WebHost): Api {
  return async (method, path, body, sessionId) => {
    const response = await fetch(host.url + path, {
      method,
      headers: { 'content-type': 'application/json', ...(sessionId === undefined ? {} : { 'x-session-id': sessionId }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    let json: unknown = undefined
    try {
      json = JSON.parse(text)
    } catch {
      json = undefined
    }
    return { status: response.status, text, json }
  }
}

/**
 * 发一条消息并读完 SSE。approval 事件按 `allow` 回答（这是页面的真实通路）；
 * 记录下审批事件与回答结果，供用例断言。
 */
async function chat(host: WebHost, sessionId: string, message: string, allow = true): Promise<SseEvent[]> {
  const response = await fetch(host.url + '/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': sessionId },
    body: JSON.stringify({ message }),
  })
  assert.equal(response.status, 200, `chat 应返回 200，实际 ${response.status}`)
  const events: SseEvent[] = []
  const body = response.body
  if (body === null) return events
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let boundary = buffer.indexOf('\n\n')
    while (boundary >= 0) {
      const chunk = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + 2)
      const lines = chunk.split('\n')
      const name = lines.find((line) => line.startsWith('event: '))?.slice(7) ?? ''
      const dataLine = lines.find((line) => line.startsWith('data: '))?.slice(6) ?? ''
      let data: Record<string, unknown> = {}
      try {
        data = JSON.parse(dataLine) as Record<string, unknown>
      } catch {
        data = {}
      }
      events.push({ event: name, data })
      if (name === 'approval') {
        const answer = await fetch(host.url + '/api/approval', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-session-id': sessionId },
          body: JSON.stringify({ id: data.id, allow }),
        })
        events.push({ event: 'approval-answer', data: { status: answer.status, body: await answer.text() } })
      }
      boundary = buffer.indexOf('\n\n')
    }
  }
  return events
}

function toolResultOf(events: SseEvent[]): { content: string; isError?: boolean } {
  const result = events.find((event) => event.event === 'tool-result')
  assert.ok(result !== undefined, 'SSE 必须给出 tool-result')
  return result.data as unknown as { content: string; isError?: boolean }
}

/** 轮询 /api/jobs 直到该任务不再是 running/stopping；不靠 sleep 猜时序。 */
async function waitSettled(api: Api, sessionId: string, id: string): Promise<JobRow> {
  const deadline = Date.now() + 20_000
  let last: JobRow | undefined
  while (Date.now() < deadline) {
    const response = await api('GET', '/api/jobs', undefined, sessionId)
    assert.equal(response.status, 200)
    const payload = response.json as JobsPayload
    last = payload.jobs.find((job) => job.id === id)
    if (last !== undefined && last.status !== 'running' && last.status !== 'stopping') return last
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.fail(`任务 ${id} 在 20s 内没有结算（最后状态 ${last?.status ?? 'missing'}）`)
}

async function openSession(api: Api): Promise<string> {
  const response = await api('POST', '/api/session', {})
  assert.equal(response.status, 200, response.text)
  return (response.json as { sessionId: string }).sessionId
}

test('job_start 走审批、落进 /api/jobs live 行，/output 按偏移读取且不推进模型游标', async () => {
  const fixture = await makeFixture()
  const { script, llmFactory } = scripted()
  const host = await startHost(fixture, llmFactory)
  try {
    const api = client(host)
    const sessionId = await openSession(api)

    const initial = await api('GET', '/api/jobs', undefined, sessionId)
    assert.equal(initial.status, 200)
    const empty = initial.json as JobsPayload
    assert.equal(empty.schemaVersion, 1)
    assert.equal(empty.available, true)
    assert.deepEqual(empty.jobs, [])

    const command = 'node -e "console.log(\'alpha\');setTimeout(()=>console.log(\'beta\'),150)"'
    script.push({ tool: { name: 'job_start', arguments: { command } } }, { text: 'started' })
    const events = await chat(host, sessionId, 'start a background job')

    const names = events.map((event) => event.event)
    assert.ok(names.includes('tool'), 'SSE 必须先给出 tool 事件')
    assert.ok(names.includes('approval'), 'job_start 必须先问审批')
    assert.ok(names.indexOf('tool') < names.indexOf('tool-result'))
    const approval = events.find((event) => event.event === 'approval')
    assert.ok(approval !== undefined)
    assert.equal(approval.data.command, command)
    assert.equal(approval.data.cwd, fixture.cwd)
    const answer = events.find((event) => event.event === 'approval-answer')
    assert.ok(answer !== undefined)
    assert.equal(answer.data.status, 200)
    assert.equal(JSON.parse(String(answer.data.body)).resolved, true)

    const started = toolResultOf(events)
    assert.equal(started.isError ?? false, false, started.content)
    const projection = JSON.parse(started.content) as { id: string; status: string; owner?: string }
    assert.match(projection.id, /^shell-[0-9a-f]{16}$/)
    assert.equal(projection.owner, sessionId, '任务必须归属发起它的会话')

    const live = (await api('GET', '/api/jobs', undefined, sessionId)).json as JobsPayload
    assert.equal(live.jobs.length, 1)
    assert.equal(live.jobs[0].id, projection.id)
    assert.equal(live.jobs[0].live, true)
    assert.equal(live.jobs[0].kind, 'shell')
    assert.equal(typeof live.jobs[0].outputBytes, 'number')
    assert.ok(live.jobs[0].status === 'running' || live.jobs[0].status === 'completed')

    const settled = await waitSettled(api, sessionId, projection.id)
    assert.equal(settled.status, 'completed')
    assert.equal(settled.exitCode, 0)
    assert.equal(settled.live, true)

    const first = await api('GET', `/api/jobs/${projection.id}/output?offset=0`, undefined, sessionId)
    assert.equal(first.status, 200)
    const payload = first.json as OutputPayload
    assert.equal(payload.id, projection.id)
    assert.equal(payload.status, 'completed')
    assert.equal(payload.live, true)
    assert.equal(payload.output, 'alpha\nbeta\n')
    assert.equal(payload.from, 0)
    assert.equal(payload.nextOffset, 11)
    assert.equal(payload.lostBytes, 0)
    assert.equal(payload.outputBytes, 11)

    const again = await api('GET', `/api/jobs/${projection.id}/output?offset=0`, undefined, sessionId)
    assert.equal(again.text, first.text, '按绝对偏移读取必须可重复')
    const noOffset = await api('GET', `/api/jobs/${projection.id}/output`, undefined, sessionId)
    assert.equal((noOffset.json as OutputPayload).from, 0, '省略 offset 等价于从头读取')

    assert.equal((await api('GET', `/api/jobs/${projection.id}/output?offset=-1`, undefined, sessionId)).status, 400)
    assert.equal((await api('GET', '/api/jobs/shell-0000000000000000/output?offset=0', undefined, sessionId)).status, 404)

    // 人类读过之后，模型游标仍在 0：下一轮 job_output 仍拿到全部输出。
    script.push({ tool: { name: 'job_output', arguments: { id: projection.id } } }, { text: 'read' })
    const modelRead = toolResultOf(await chat(host, sessionId, 'read the output'))
    assert.equal(modelRead.isError ?? false, false, modelRead.content)
    const modelPayload = JSON.parse(modelRead.content) as { output: string; from: number; nextOffset: number }
    assert.equal(modelPayload.output, 'alpha\nbeta\n')
    assert.equal(modelPayload.from, 0)
    assert.equal(modelPayload.nextOffset, 11)

    script.push({ tool: { name: 'job_output', arguments: { id: projection.id } } }, { text: 'read again' })
    const modelAgain = toolResultOf(await chat(host, sessionId, 'read the output again'))
    assert.equal((JSON.parse(modelAgain.content) as { output: string }).output, '', '模型第二次读取不应重复给内容')
  } finally {
    await host.close()
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('owner 隔离：另一个会话看不到任务，output 与 kill 都是 404', async () => {
  const fixture = await makeFixture()
  const { script, llmFactory } = scripted()
  const host = await startHost(fixture, llmFactory)
  try {
    const api = client(host)
    const sessionA = await openSession(api)
    const sessionB = await openSession(api)
    assert.notEqual(sessionA, sessionB)

    script.push({ tool: { name: 'job_start', arguments: { command: 'node -e "setTimeout(()=>{},20000)"' } } }, { text: 'started' })
    const started = toolResultOf(await chat(host, sessionA, 'start a long job'))
    const jobId = (JSON.parse(started.content) as { id: string }).id

    const foreignList = (await api('GET', '/api/jobs', undefined, sessionB)).json as JobsPayload
    assert.equal(foreignList.available, true)
    assert.deepEqual(foreignList.jobs, [], 'B 的 /api/jobs 不能出现 A 的任务')

    assert.equal((await api('GET', `/api/jobs/${jobId}/output?offset=0`, undefined, sessionB)).status, 404)
    assert.equal((await api('POST', `/api/jobs/${jobId}/kill`, {}, sessionB)).status, 404)

    const ownList = (await api('GET', '/api/jobs', undefined, sessionA)).json as JobsPayload
    assert.equal(ownList.jobs.some((job) => job.id === jobId), true, 'A 自己能列出任务')
    assert.equal((await api('GET', `/api/jobs/${jobId}/output?offset=0`, undefined, sessionA)).status, 200)

    const killed = await api('POST', `/api/jobs/${jobId}/kill`, {}, sessionA)
    assert.equal(killed.status, 200)
    assert.equal((killed.json as { outcome: string }).outcome, 'requested')
    await waitSettled(api, sessionA, jobId)
  } finally {
    await host.close()
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('POST /kill 请求停止并等待结算；已结算再 kill 得到 already-finished；approve 回调能自动放行', async () => {
  const fixture = await makeFixture()
  const { script, llmFactory } = scripted()
  const host = await startHost(fixture, llmFactory, async () => true)
  try {
    const api = client(host)
    const sessionId = await openSession(api)

    script.push({ tool: { name: 'job_start', arguments: { command: 'node -e "setTimeout(()=>{},20000)"' } } }, { text: 'started' })
    const events = await chat(host, sessionId, 'start a long job')
    assert.equal(events.some((event) => event.event === 'approval'), false, 'approve 回调自动放行时不再发 approval 事件')
    const jobId = (JSON.parse(toolResultOf(events).content) as { id: string }).id

    const killed = await api('POST', `/api/jobs/${jobId}/kill`, {}, sessionId)
    assert.equal(killed.status, 200)
    const killPayload = killed.json as { outcome: string; job: JobRow }
    assert.equal(killPayload.outcome, 'requested')
    assert.equal(killPayload.job.id, jobId)

    const settled = await waitSettled(api, sessionId, jobId)
    assert.equal(settled.status, 'killed')
    assert.equal(settled.exitCode, 1)
    assert.match(settled.detail ?? '', /cancelled by the user/, '用户停止的原因写进 detail')

    const again = await api('POST', `/api/jobs/${jobId}/kill`, {}, sessionId)
    assert.equal(again.status, 200)
    assert.equal((again.json as { outcome: string }).outcome, 'already-finished')
  } finally {
    await host.close()
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('输出环上限在 HTTP 上可见：outputBytes 是真实总量，读取被截断并报告 lostBytes', async () => {
  const fixture = await makeFixture()
  const { script, llmFactory } = scripted()
  const host = await startHost(fixture, llmFactory)
  try {
    const api = client(host)
    const sessionId = await openSession(api)

    script.push({ tool: { name: 'job_start', arguments: { command: 'node -e "process.stdout.write(\'x\'.repeat(300000))"' } } }, { text: 'started' })
    const jobId = (JSON.parse(toolResultOf(await chat(host, sessionId, 'big output')).content) as { id: string }).id
    await waitSettled(api, sessionId, jobId)

    const response = await api('GET', `/api/jobs/${jobId}/output?offset=0`, undefined, sessionId)
    assert.equal(response.status, 200)
    const payload = response.json as OutputPayload
    assert.equal(payload.outputBytes, 300_000)
    assert.equal(payload.nextOffset, 300_000)
    assert.ok(payload.lostBytes > 0, `被丢弃的字节要报告，实际 ${payload.lostBytes}`)
    assert.ok(payload.from > 0)
    assert.ok(payload.output.length > 0)
    assert.ok(payload.output.length <= 256 * 1024 + 4, `读取必须被环上限约束，实际 ${payload.output.length}`)
    assert.match(payload.output, /^x+$/)
  } finally {
    await host.close()
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('重启同一个 home/cwd 后只剩只读历史：状态/exitCode 正确、output 标 unavailable、任务不重跑', async () => {
  const fixture = await makeFixture()
  const { script, llmFactory } = scripted()
  const counter = join(fixture.cwd, 'counter.txt')
  let sessionId = ''
  let jobId = ''
  let ghostId = ''

  const first = await startHost(fixture, llmFactory)
  try {
    const api = client(first)
    sessionId = await openSession(api)
    const command = 'node -e "require(\'node:fs\').appendFileSync(\'counter.txt\',\'x\');console.log(\'ran\')"'
    script.push({ tool: { name: 'job_start', arguments: { command } } }, { text: 'started' })
    const events = await chat(first, sessionId, 'start the counter job')
    jobId = (JSON.parse(toolResultOf(events).content) as { id: string }).id
    const settled = await waitSettled(api, sessionId, jobId)
    assert.equal(settled.status, 'completed')
    assert.equal(await readFile(counter, 'utf8'), 'x', '命令必须真的执行过一次')
  } finally {
    await first.close()
  }

  try {
    // 一段只有 job/start、没有 job/end 的历史：已经落盘，读取方必须保留为 unknown。
    const sessionFile = join(fixture.home, 'sessions', `${sessionId}.jsonl`)
    const lines = (await readFile(sessionFile, 'utf8')).split('\n').filter((line) => line.length > 0)
    const last = JSON.parse(lines[lines.length - 1]) as { seq: number }
    ghostId = 'shell-ffffffffffffffff'
    await appendFile(
      sessionFile,
      `${JSON.stringify({
        seq: last.seq + 1,
        time: Date.now(),
        type: 'job/start',
        data: { id: ghostId, kind: 'shell', label: 'interrupted', startedAt: Date.now(), tool: 'job_start' },
      })}\n`,
    )

    const second = await startHost(fixture, llmFactory)
    try {
      const api = client(second)
      const reopened = await api('POST', '/api/session', { sessionId })
      assert.equal(reopened.status, 200, reopened.text)
      assert.equal((reopened.json as { sessionId: string }).sessionId, sessionId)

      const history = (await api('GET', '/api/jobs', undefined, sessionId)).json as JobsPayload
      assert.equal(history.available, true)
      assert.ok(history.jobs.length >= 2, '历史里应同时有已完成任务与缺 end 的任务')
      assert.equal(history.jobs[0].id, ghostId, '任务按开始时间倒序')
      assert.equal(history.jobs[0].status, 'unknown', '缺 job/end 的历史必须保持 unknown，不推断')
      assert.equal(history.jobs[0].live, false)

      const completed = history.jobs.find((job) => job.id === jobId)
      assert.ok(completed !== undefined)
      assert.equal(completed.live, false)
      assert.equal(completed.status, 'completed')
      assert.equal(completed.exitCode, 0)
      assert.equal(typeof completed.endedAt, 'number')

      for (const row of [completed, history.jobs[0]]) {
        const response = await api('GET', `/api/jobs/${row.id}/output?offset=0`, undefined, sessionId)
        assert.equal(response.status, 200)
        const payload = response.json as OutputPayload
        assert.equal(payload.id, row.id)
        assert.equal(payload.live, false)
        assert.equal(payload.output, '')
        assert.equal(payload.unavailable, true, '历史行没有进程内输出环')
        assert.match(payload.reason ?? '', /in memory/)
      }

      // 进程已不存在的历史行：停止请求必须明确拒绝，而不是装作能停。
      assert.equal((await api('POST', `/api/jobs/${jobId}/kill`, {}, sessionId)).status, 409)
      assert.equal(await readFile(counter, 'utf8'), 'x', '重启不得重新执行任务')
    } finally {
      await second.close()
    }
  } finally {
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
