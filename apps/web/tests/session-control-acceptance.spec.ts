import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startWebHost } from '@new-harness/web'
import { createHarness } from '@new-harness/base'
import { readSessionEvents } from '@new-harness/session-persistence-jsonl'
import type { ChatRequest, LlmMessage, LlmProvider, StreamEvent } from '@new-harness/llm'
import { withJudgeStub } from './judge-stub.ts'

// --- 测试夹具 ---------------------------------------------------------------

interface Fixture {
  readonly root: string
  readonly cwd: string
  readonly home: string
  cleanup(): void
}

/**
 * 每例独立的临时目录：自建 HARNESS_DIST（index.html 带 #root），
 * 以及独立的 cwd / home。清理时恢复 HARNESS_DIST。
 */
function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'dsh-web-accept-'))
  const dist = join(root, 'dist')
  mkdirSync(dist, { recursive: true })
  writeFileSync(
    join(dist, 'index.html'),
    '<!doctype html><html><head><title>fixture</title></head><body><div id="root"></div></body></html>',
    'utf8',
  )
  const cwd = join(root, 'cwd')
  mkdirSync(cwd, { recursive: true })
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const previous = process.env.HARNESS_DIST
  process.env.HARNESS_DIST = dist
  return {
    root,
    cwd,
    home,
    cleanup() {
      if (previous === undefined) delete process.env.HARNESS_DIST
      else process.env.HARNESS_DIST = previous
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    },
  }
}

// --- 脚本 provider ----------------------------------------------------------

interface Control {
  readonly entered: Promise<void>
  readonly gate: Promise<void>
  readonly mark: () => void
  readonly release: () => void
}

/** 一个可等待的开关：provider 先 mark() 再 await gate，测试 release() 放行。 */
function control(): Control {
  let release!: () => void
  let mark!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const entered = new Promise<void>((resolve) => {
    mark = resolve
  })
  return { entered, gate, mark, release }
}

interface Step {
  readonly text?: string
  /** 本步在 gate 之后发出一个工具调用，用来制造运行中的下一步。 */
  readonly tool?: { readonly name: string; readonly arguments: string }
  readonly control?: Control
}

/**
 * 按调用顺序回放的脚本 provider：每个模型请求消耗一个 step。
 * 请求对象在 stream() 被调用的当下就记录，方便测试等到“下一次请求”。
 */
class Script {
  readonly requests: ChatRequest[] = []
  private cursor = 0
  private readonly steps: readonly Step[]

  constructor(steps: readonly Step[]) {
    this.steps = steps
  }

  provider(): LlmProvider {
    return {
      stream: (request) => {
        const index = this.cursor
        const step = this.steps[index]
        if (step === undefined) throw new Error(`scripted provider has no step for model call ${index + 1}`)
        this.cursor += 1
        this.requests.push(request)
        return this.run(step, index + 1)
      },
    }
  }

  private async *run(step: Step, callNumber: number): AsyncGenerator<StreamEvent> {
    if (step.text !== undefined) yield { type: 'text-delta', text: step.text }
    if (step.control !== undefined) {
      step.control.mark()
      await step.control.gate
    }
    if (step.tool !== undefined) {
      yield {
        type: 'tool-call',
        callId: `call-${callNumber}`,
        name: step.tool.name,
        arguments: step.tool.arguments,
      }
    }
    yield { type: 'done', finishReason: step.tool === undefined ? 'stop' : 'tool-calls' }
  }
}

// --- HTTP / SSE / 记录工具 ---------------------------------------------------

interface HttpResult {
  readonly status: number
  readonly text: string
  readonly json: any
}

async function call(
  base: string,
  sessionId: string | undefined,
  method: string,
  path: string,
  body?: unknown,
): Promise<HttpResult> {
  const headers: Record<string, string> = { connection: 'close' }
  if (sessionId !== undefined) headers['x-session-id'] = sessionId
  if (body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let json: any
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, text, json }
}

interface SseEvent {
  readonly event: string
  readonly data: string
}

async function collectSse(response: Response): Promise<SseEvent[]> {
  const events: SseEvent[] = []
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const flush = (): void => {
    const normalized = buffer.replace(/\r\n/g, '\n')
    const blocks = normalized.split('\n\n')
    buffer = blocks.pop() ?? ''
    for (const block of blocks) {
      let event = 'message'
      let data = ''
      for (const line of block.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice('event: '.length)
        else if (line.startsWith('data: ')) data += line.slice('data: '.length)
      }
      events.push({ event, data })
    }
  }
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    flush()
  }
  buffer += decoder.decode()
  flush()
  return events
}

interface ChatHandle {
  readonly response: Response
  readonly events: Promise<SseEvent[]>
}

async function openChat(base: string, sessionId: string, message: string): Promise<ChatHandle> {
  const response = await fetch(base + '/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': sessionId },
    body: JSON.stringify({ message }),
  })
  const events =
    response.status === 200
      ? collectSse(response)
      : response.text().then((text) => Promise.reject(new Error(`chat failed: ${response.status} ${text}`)))
  return { response, events }
}

async function waitFor<T>(
  label: string,
  probe: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 10_000,
): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = await probe()
    if (value !== undefined) return value
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/**
 * 读会话事件；文件刚创建、header 还没落盘时按“暂时没有事件”处理并让轮询重试。
 * 真正的损坏（非空但坏 JSON）仍然抛出，不被吞掉。
 * @param home - harness home。
 * @param sessionId - 会话 id。
 * @returns 已落盘的事件；空文件时是空数组。
 */
async function readEventsOrEmpty(home: string, sessionId: string) {
  try {
    return await readSessionEvents(home, sessionId)
  } catch (error) {
    if (/is empty/.test(error instanceof Error ? error.message : String(error))) return []
    throw error
  }
}

function sessionHeader(home: string, sessionId: string): any {
  const line = readFileSync(join(home, 'sessions', `${sessionId}.jsonl`), 'utf8').split(/\r?\n/, 1)[0]!
  return JSON.parse(line)
}

function messageText(message: LlmMessage): string {
  if (typeof message.content === 'string') return message.content
  return message.content.map((block) => (block.type === 'text' ? block.text : '')).join('')
}

function dataOf(event: { data: unknown }): any {
  return event.data as any
}

// --- 用例 --------------------------------------------------------------------

test('单删空闲会话：移除记录、复用已打开会话，过期的恢复请求不会重新建档', async () => {
  const fx = fixture()
  const host = await startWebHost({ cwd: fx.cwd, home: fx.home, port: 0 })
  try {
    const remove = (sessionId: string) => call(host.url, host.sessionId, 'POST', '/api/session/delete', { sessionId })
    const current = async () => (await call(host.url, undefined, 'GET', '/api/session')).json.sessionId
    const ids = async () => (await call(host.url, undefined, 'GET', '/api/sessions')).json.sessions.map(
      (row: { id: string }) => row.id,
    )
    const target = (await call(host.url, undefined, 'POST', '/api/session', {})).json.sessionId
    assert.equal(await current(), target)
    const results = await Promise.all([remove(target), remove(target)])
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 404])
    assert.deepEqual(results.find((result) => result.status === 200)?.json, { sessionId: target, deleted: true })
    assert.equal(await current(), host.sessionId)
    const stale = await call(host.url, undefined, 'POST', '/api/session', { sessionId: target })
    assert.equal(stale.status, 404)
    assert.deepEqual(await ids(), [host.sessionId])
    assert.equal((await remove(host.sessionId)).status, 200)
    const fresh = await current()
    assert.ok(fresh && fresh !== host.sessionId)
    assert.deepEqual(await ids(), [fresh])
    assert.equal((await call(host.url, fresh, 'GET', '/api/turns')).status, 200)
  } finally {
    await host.close()
    fx.cleanup()
  }
})

test('单删只触及目标文件，不抢走其他宿主持有的写权', async () => {
  const fx = fixture()
  const host = await startWebHost({ cwd: fx.cwd, home: fx.home, port: 0 })
  // 同一 home 的多个 Web 壳共享 hostd；独立 harness 才是另一个写者。
  const other = await createHarness({ cwd: fx.cwd, home: fx.home })
  try {
    const remove = (sessionId: string) => call(host.url, undefined, 'POST', '/api/session/delete', { sessionId })
    assert.equal((await remove('../outside')).status, 400)
    const file = join(fx.home, 'sessions', `${other.sessionId}.jsonl`)
    const lease = readFileSync(file + '.lease', 'utf8')
    const saved = readFileSync(file, 'utf8')
    assert.equal((await remove(other.sessionId)).status, 409)
    assert.equal(readFileSync(file + '.lease', 'utf8'), lease)
    assert.equal(readFileSync(file, 'utf8'), saved)
    writeFileSync(join(fx.home, 'sessions', 'unreadable.jsonl'), 'broken record', 'utf8')
    assert.equal((await remove('unreadable')).status, 200)
    assert.equal((await remove('unreadable')).status, 404)
  } finally {
    await other.dispose()
    await host.close()
    fx.cleanup()
  }
})

test('队列：运行中入队/列表/删除、chat 409、按序执行且 source=queue', { timeout: 60_000 }, async () => {
  const fx = fixture()
  const first = control()
  const script = new Script([{ text: 'first-turn', control: first }, { text: 'queued-B done' }])
  const host = await startWebHost({
    cwd: fx.cwd,
    home: fx.home,
    port: 0,
    llmFactory: withJudgeStub(() => script.provider()),
  })
  try {
    const sid = host.sessionId

    // 空白消息 400（队列是“未开始的消息”，空白没有意义）。
    const blank = await call(host.url, sid, 'POST', '/api/session/queue', { message: '   ' })
    assert.equal(blank.status, 400)
    assert.match(blank.text, /message/i)

    const chat = await openChat(host.url, sid, 'first')
    assert.equal(chat.response.status, 200)
    await waitFor('first model call', () => (script.requests.length >= 1 ? true : undefined))

    const deletion = await call(host.url, sid, 'POST', '/api/session/delete', { sessionId: sid })
    assert.equal(deletion.status, 409)

    // 运行中再开一轮：409，错误文本指向 queue / steer。
    const busy = await call(host.url, sid, 'POST', '/api/chat', { message: 'second' })
    assert.equal(busy.status, 409)
    assert.match(busy.text, /queue/)
    assert.match(busy.text, /steer/)

    const queuedA = await call(host.url, sid, 'POST', '/api/session/queue', { message: 'queued-A' })
    assert.equal(queuedA.status, 200)
    assert.equal(queuedA.json.queued.content, 'queued-A')
    assert.equal(typeof queuedA.json.queued.id, 'string')
    assert.equal(typeof queuedA.json.queued.at, 'number')

    const queuedB = await call(host.url, sid, 'POST', '/api/session/queue', { message: 'queued-B' })
    assert.equal(queuedB.status, 200)
    assert.notEqual(queuedA.json.queued.id, queuedB.json.queued.id)

    const listed = await call(host.url, sid, 'GET', '/api/session/queue')
    assert.equal(listed.status, 200)
    assert.equal(listed.json.sessionId, sid)
    assert.deepEqual(
      listed.json.queue.map((item: any) => item.content),
      ['queued-A', 'queued-B'],
    )

    const removed = await call(host.url, sid, 'DELETE', `/api/session/queue/${queuedA.json.queued.id}`)
    assert.equal(removed.status, 200)
    assert.deepEqual(removed.json, { removed: true, id: queuedA.json.queued.id })

    const removedAgain = await call(host.url, sid, 'DELETE', `/api/session/queue/${queuedA.json.queued.id}`)
    assert.equal(removedAgain.status, 404)
    const unknownDelete = await call(host.url, sid, 'DELETE', '/api/session/queue/no-such-queue-entry')
    assert.equal(unknownDelete.status, 404)

    // 释放当前轮：队列里剩下的 queued-B 必须自己跑成下一轮。
    first.release()
    const streamed = await chat.events
    assert.ok(streamed.some((event) => event.event === 'done'))

    await waitFor('two completed turns', async () => {
      const events = await readEventsOrEmpty(fx.home, sid)
      return events.filter((event) => event.type === 'turn/end').length >= 2 ? events : undefined
    })

    const events = await readSessionEvents(fx.home, sid)
    const starts = events
      .filter((event) => event.type === 'turn/start')
      .map((event) => dataOf(event).input)
    assert.deepEqual(starts, ['first', 'queued-B'])

    const queuedMessages = events.filter(
      (event) => event.type === 'user/message' && dataOf(event).source === 'queue',
    )
    assert.equal(queuedMessages.length, 1)
    assert.equal(dataOf(queuedMessages[0]!).content, 'queued-B')
    assert.ok(
      !events.some(
        (event) => event.type === 'user/message' && dataOf(event).content === 'queued-A',
      ),
      'deleted queued-A must never execute',
    )
    assert.equal(events.filter((event) => event.type === 'turn/end').length, 2)

    // 已经投递过的 B 再删：404（“已投递/不存在删除 404”）。
    const deleteAfterRun = await call(host.url, sid, 'DELETE', `/api/session/queue/${queuedB.json.queued.id}`)
    assert.equal(deleteAfterRun.status, 404)

    const drained = await call(host.url, sid, 'GET', '/api/session/queue')
    assert.deepEqual(drained.json.queue, [])
  } finally {
    first.release()
    await host.close()
    fx.cleanup()
  }
})

test('steer：注入当前轮下一步、record source=steer、turn 数不增加、轮后 409', { timeout: 60_000 }, async () => {
  const fx = fixture()
  const opening = control()
  const after = control()
  const script = new Script([
    { text: 'step-one', control: opening, tool: { name: 'list_dir', arguments: '{"path":"."}' } },
    { text: 'step-two', control: after },
  ])
  const host = await startWebHost({
    cwd: fx.cwd,
    home: fx.home,
    port: 0,
    llmFactory: withJudgeStub(() => script.provider()),
  })
  try {
    const sid = host.sessionId
    const chat = await openChat(host.url, sid, 'open-turn')
    assert.equal(chat.response.status, 200)
    await waitFor('first model call', () => (script.requests.length >= 1 ? true : undefined))
    assert.equal(script.requests.length, 1)

    const steered = await call(host.url, sid, 'POST', '/api/session/steer', { message: 'steer-now' })
    assert.equal(steered.status, 200)
    assert.deepEqual(steered.json, { injected: true, sessionId: sid })

    // 释放第一步：工具调用执行，然后同轮第二步的请求必须包含注入文本。
    opening.release()
    await waitFor('second model call', () => (script.requests.length >= 2 ? true : undefined))
    const secondRequest = script.requests[1]!
    assert.ok(
      secondRequest.messages.some((message) => messageText(message).includes('steer-now')),
      'the running turn’s next request must carry the steered text',
    )

    const steerEvent = await waitFor('steer record event', async () => {
      const events = await readEventsOrEmpty(fx.home, sid)
      const found = events.find(
        (event) => event.type === 'user/message' && dataOf(event).source === 'steer',
      )
      return found
    })
    assert.equal(dataOf(steerEvent).content, 'steer-now')

    after.release()
    await chat.events
    await waitFor('turn ended in record', async () => {
      const persisted = await readEventsOrEmpty(fx.home, sid)
      return persisted.some((event) => event.type === 'turn/end') ? true : undefined
    })

    const events = await readSessionEvents(fx.home, sid)
    assert.equal(events.filter((event) => event.type === 'turn/start').length, 1, 'steer must not open a turn')
    assert.equal(events.filter((event) => event.type === 'turn/end').length, 1)

    const startSeq = events.find((event) => event.type === 'turn/start')!.seq
    const endSeq = events.find((event) => event.type === 'turn/end')!.seq
    assert.ok(steerEvent.seq > startSeq && steerEvent.seq < endSeq)

    const late = await call(host.url, sid, 'POST', '/api/session/steer', { message: 'too-late' })
    assert.equal(late.status, 409)
  } finally {
    opening.release()
    after.release()
    await host.close()
    fx.cleanup()
  }
})

test('fork：开放轮次中间切点逐条复制、header meta、默认轮次边界、不激活子会话', { timeout: 90_000 }, async () => {
  const fx = fixture()
  const firstTurn = control()
  const secondTurn = control()
  const script = new Script([
    { text: 'turn-one', control: firstTurn },
    { text: 'turn-two', control: secondTurn },
  ])
  const host = await startWebHost({
    cwd: fx.cwd,
    home: fx.home,
    port: 0,
    llmFactory: withJudgeStub(() => script.provider()),
  })
  try {
    const sid = host.sessionId

    const firstChat = await openChat(host.url, sid, 'turn-one')
    await waitFor('first model call', () => (script.requests.length >= 1 ? true : undefined))
    firstTurn.release()
    await firstChat.events
    await waitFor('first turn ended', async () => {
      const events = await readEventsOrEmpty(fx.home, sid)
      return events.some((event) => event.type === 'turn/end') ? true : undefined
    })

    const secondChat = await openChat(host.url, sid, 'turn-two')
    await waitFor('second model call', () => (script.requests.length >= 2 ? true : undefined))

    // 等持久化落到“第二轮已经开了、还没有 turn/end”的位置：切点在开放轮次中间。
    const openTurn = await waitFor('second turn request recorded', async () => {
      const events = await readEventsOrEmpty(fx.home, sid)
      const secondStart = events.find(
        (event) => event.type === 'turn/start' && dataOf(event).input === 'turn-two',
      )
      if (secondStart === undefined) return undefined
      const last = events.at(-1)!
      if (last.seq <= secondStart.seq) return undefined
      if (events.some((event) => event.type === 'turn/end' && event.seq > secondStart.seq)) return undefined
      return events
    })
    const atSeq = openTurn.at(-1)!.seq
    assert.notEqual(openTurn.at(-1)!.type, 'turn/end')

    const forked = await call(host.url, sid, 'POST', '/api/session/fork', { sessionId: sid, atSeq })
    assert.equal(forked.status, 200)
    assert.equal(forked.json.forkedFrom, sid)
    assert.equal(forked.json.atSeq, atSeq)
    assert.notEqual(forked.json.sessionId, sid)

    const childEvents = await readSessionEvents(fx.home, forked.json.sessionId)
    assert.equal(childEvents.length, atSeq + 1, 'child must copy exactly the inclusive prefix')
    for (let index = 0; index < childEvents.length; index += 1) {
      assert.equal(childEvents[index]!.seq, index)
      assert.equal(childEvents[index]!.seq, openTurn[index]!.seq)
      assert.equal(childEvents[index]!.type, openTurn[index]!.type)
      assert.deepEqual(childEvents[index]!.data, openTurn[index]!.data)
    }

    const childHeader = sessionHeader(fx.home, forked.json.sessionId)
    assert.equal(childHeader.recordId, forked.json.sessionId)
    assert.equal(childHeader.meta.forkedFrom, sid)
    assert.equal(childHeader.meta.inheritedEventCount, atSeq + 1)

    // fork 不激活子会话：活动会话仍是源会话。
    const active = await call(host.url, undefined, 'GET', '/api/session')
    assert.equal(active.json.sessionId, sid)

    // 不带 atSeq：复制到最近的 turn 边界（第一轮的 turn/end），不带打开的第二轮。
    const sourceBeforeDefault = await readSessionEvents(fx.home, sid)
    const lastBoundary = sourceBeforeDefault.filter((event) => event.type === 'turn/end').at(-1)!
    const defaultFork = await call(host.url, sid, 'POST', '/api/session/fork', { sessionId: sid })
    assert.equal(defaultFork.status, 200)
    assert.equal(defaultFork.json.forkedFrom, sid)
    assert.equal(defaultFork.json.atSeq, undefined)

    const defaultEvents = await readSessionEvents(fx.home, defaultFork.json.sessionId)
    assert.equal(defaultEvents.length, lastBoundary.seq + 1)
    assert.equal(defaultEvents.at(-1)!.type, 'turn/end')
    assert.ok(
      !defaultEvents.some(
        (event) => event.type === 'turn/start' && dataOf(event).input === 'turn-two',
      ),
      'default fork must stop at the turn boundary, not include the open turn',
    )
    for (let index = 0; index < defaultEvents.length; index += 1) {
      assert.deepEqual(defaultEvents[index]!.data, sourceBeforeDefault[index]!.data)
      assert.equal(defaultEvents[index]!.type, sourceBeforeDefault[index]!.type)
    }

    const tooFar = await call(host.url, sid, 'POST', '/api/session/fork', {
      sessionId: sid,
      atSeq: atSeq + 10_000,
    })
    assert.equal(tooFar.status, 400)
    const malformed = await call(host.url, sid, 'POST', '/api/session/fork', {
      sessionId: sid,
      atSeq: 'not-a-number',
    })
    assert.equal(malformed.status, 400)
    const missing = await call(host.url, sid, 'POST', '/api/session/fork', {
      sessionId: 'session-does-not-exist',
    })
    assert.equal(missing.status, 404)

    secondTurn.release()
    await secondChat.events
  } finally {
    firstTurn.release()
    secondTurn.release()
    await host.close()
    fx.cleanup()
  }
})

test('队列只活在宿主进程内：重启后为空且消息不执行', { timeout: 60_000 }, async () => {
  const fx = fixture()
  const slow = control()
  const script = new Script([{ text: 'long-turn', control: slow }])
  const factory = (): LlmProvider => script.provider()
  type Host = Awaited<ReturnType<typeof startWebHost>>
  let host: Host | undefined = await startWebHost({
    cwd: fx.cwd,
    home: fx.home,
    port: 0,
    llmFactory: withJudgeStub(factory),
  })
  let restarted: Host | undefined
  let chatResponse: Response | undefined
  try {
    const sid = host.sessionId
    chatResponse = await fetch(host.url + '/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': sid },
      body: JSON.stringify({ message: 'restart-turn' }),
    })
    assert.equal(chatResponse.status, 200)
    await waitFor('first model call', () => (script.requests.length >= 1 ? true : undefined))

    const queued = await call(host.url, sid, 'POST', '/api/session/queue', { message: 'ghost-message' })
    assert.equal(queued.status, 200)
    const listed = await call(host.url, sid, 'GET', '/api/session/queue')
    assert.equal(listed.json.queue.length, 1)

    // 关掉宿主：队列随进程消失，消息不落 record、不产生新一轮。
    await host.close()
    host = undefined

    restarted = await startWebHost({ cwd: fx.cwd, home: fx.home, port: 0, llmFactory: withJudgeStub(factory) })
    const fresh = await call(restarted.url, restarted.sessionId, 'GET', '/api/session/queue')
    assert.equal(fresh.status, 200)
    assert.deepEqual(fresh.json.queue, [])
    assert.equal(fresh.json.sessionId, restarted.sessionId)

    const stale = await call(restarted.url, sid, 'GET', '/api/session/queue')
    assert.equal(stale.status, 404)

    const events = await readSessionEvents(fx.home, sid)
    assert.ok(
      !events.some(
        (event) => event.type === 'user/message' && dataOf(event).content === 'ghost-message',
      ),
      'queued message must not become a record entry after restart',
    )
    assert.ok(
      !events.some(
        (event) => event.type === 'turn/start' && dataOf(event).input === 'ghost-message',
      ),
    )
  } finally {
    slow.release()
    try {
      await chatResponse?.body?.cancel()
    } catch {
      // 宿主关闭时连接可能已经断开；清理动作本身不是断言对象。
    }
    if (restarted !== undefined) await restarted.close()
    if (host !== undefined) await host.close()
    fx.cleanup()
  }
})
