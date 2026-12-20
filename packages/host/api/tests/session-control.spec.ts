/**
 * 会话控制 API 的契约测试：运行中排队（含删除与顺序）、steering 注入当前轮，
 * 以及 fork 的 atSeq 前缀复制与继承标记。
 *
 * 模型是脚本化 provider：测试能精确卡在「一轮还没结束」时发 queue/steer。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '@new-harness/base'
import type { Harness } from '@new-harness/base'
import type { ChatRequest, ProviderFactory } from '@new-harness/llm'
import { forkSession, readSessionEvents } from '@new-harness/session-persistence-jsonl'
import { projectTurns } from '@new-harness/session-projection'
import { createHarnessApi } from '../src/index.ts'

/** 一个可手动结算的闸门。 */
function deferred(): { readonly promise: Promise<void>; resolve(): void } {
  let resolve!: () => void
  const promise = new Promise<void>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

/**
 * 建一个临时 harness 与 API server。
 * @param factory - 脚本化模型 provider。
 * @returns 地址、harness、home 与关闭函数。
 */
async function boot(factory: ProviderFactory): Promise<{
  url: string
  harness: Harness
  home: string
  close: () => Promise<void>
}> {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-control-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-control-home-'))
  const harness: Harness = await createHarness({ cwd, home, llmFactory: factory })
  const api = createHarnessApi({
    harness,
    forkSession: async (input) => await forkSession(home, input.sessionId, {
      ...(input.atSeq === undefined ? {} : { atSeq: input.atSeq }),
    }),
  })
  const server: Server = createServer((request, response) => { void api.handle(request, response) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    harness,
    home,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await harness.dispose()
    },
  }
}

/**
 * 轮询直到条件成立。
 * @param read - 读取条件。
 * @param timeoutMs - 超时。
 * @param what - 超时描述。
 */
async function waitFor<T>(read: () => T | undefined | Promise<T | undefined>, timeoutMs: number, what: string): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/**
 * 从当前 record 投影出回合摘要。
 * @param harness - 目标 harness。
 * @returns 回合数组。
 */
function turnsOf(harness: Harness): Array<{
  input: string
  outcome: string
  events: Array<{ type: string; seq: number; data: Record<string, unknown> }>
}> {
  return projectTurns(harness.record.events()) as never
}

test('1) 运行中排队两条，删除一条，剩余按序执行且 source=queue', async () => {
  const gate = deferred()
  const requests: ChatRequest[] = []
  let calls = 0
  const factory: ProviderFactory = () => ({
    async *stream(request) {
      requests.push(request)
      calls += 1
      if (calls === 1) {
        yield { type: 'text-delta', text: 'first' }
        await gate.promise
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      yield { type: 'text-delta', text: `reply-${calls}` }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const host = await boot(factory)
  try {
    const chat = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'one' }),
    })
    await waitFor(() => requests.length === 1 ? true : undefined, 5_000, '第一轮请求')

    // 运行中直接再发 /api/chat 仍然 409，但错误会指出 queue/steer。
    const busy = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'nope' }),
    })
    assert.equal(busy.status, 409)
    assert.match(((await busy.json()) as { error: string }).error, /queue/)

    const first = await (await fetch(`${host.url}/api/session/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'A' }),
    })).json() as { queued: { id: string; content: string } }
    const second = await (await fetch(`${host.url}/api/session/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'B' }),
    })).json() as { queued: { id: string; content: string } }
    assert.equal(first.queued.content, 'A')

    const listed = await (await fetch(`${host.url}/api/session/queue`)).json() as {
      queue: Array<{ id: string; content: string }>
    }
    assert.deepEqual(listed.queue.map((entry) => entry.content), ['A', 'B'])
    assert.equal(listed.queue[0]?.id, first.queued.id)

    // 删除 B：只剩 A 在队列里。
    const removed = await fetch(`${host.url}/api/session/queue/${second.queued.id}`, { method: 'DELETE' })
    assert.equal(removed.status, 200)
    const afterDelete = await (await fetch(`${host.url}/api/session/queue`)).json() as { queue: Array<{ content: string }> }
    assert.deepEqual(afterDelete.queue.map((entry) => entry.content), ['A'])
    // 已删除的 id 再删一次是 404。
    assert.equal((await fetch(`${host.url}/api/session/queue/${second.queued.id}`, { method: 'DELETE' })).status, 404)
    // 空白消息只接受非空文本。
    assert.equal((await fetch(`${host.url}/api/session/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '  ' }),
    })).status, 400)

    gate.resolve()
    const firstBody = await chat.text()
    assert.match(firstBody, /first/)

    const turns = await waitFor(async () => {
      const current = turnsOf(host.harness)
      // 排队的一轮要等它真正结算：只等 turns.length 会在 turn/end 落盘前返回。
      return current.length === 2 && current[1]?.outcome !== undefined ? current : undefined
    }, 8_000, '排队的一轮')
    assert.deepEqual(turns.map((turn) => turn.input), ['one', 'A'])
    const queuedTurn = turns[1]!
    assert.equal(queuedTurn.outcome, 'completed')
    const start = queuedTurn.events.find((event) => event.type === 'turn/start')
    assert.equal(start?.data.source, 'queue')
    const user = queuedTurn.events.find((event) => event.type === 'user/message')
    assert.equal(user?.data.source, 'queue')
    assert.equal(user?.data.content, 'A')
    // 被删除的 B 没有执行。
    assert.equal(turns.some((turn) => turn.input === 'B'), false)
    assert.equal(requests.length, 2)
  } finally {
    await host.close()
  }
})

test('2) steer 注入当前轮下一步，不新开轮；结束后再 steer 报 409', async () => {
  const gate = deferred()
  const requests: ChatRequest[] = []
  let calls = 0
  const factory: ProviderFactory = () => ({
    async *stream(request) {
      requests.push(request)
      calls += 1
      if (calls === 1) {
        yield {
          type: 'tool-call',
          callId: 'call-todo',
          name: 'todo_write',
          arguments: JSON.stringify({ todos: [{ content: 'x', status: 'pending' }] }),
        }
        await gate.promise
        yield { type: 'done', finishReason: 'tool-calls' }
        return
      }
      yield { type: 'text-delta', text: 'done' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const host = await boot(factory)
  try {
    // 不能先 await fetch：第一段流在 gate 之前没有任何 SSE 写，响应头要等首次
    // 写入才 flush；先发请求、等 provider 收到请求，再 steer，最后开闸读响应。
    const chatPromise = fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'start' }),
    })
    await waitFor(() => requests.length === 1 ? true : undefined, 5_000, '第一轮请求')

    const steered = await fetch(`${host.url}/api/session/steer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'steer-now' }),
    })
    assert.equal(steered.status, 200)
    assert.equal(((await steered.json()) as { injected: boolean }).injected, true)

    gate.resolve()
    const chat = await chatPromise
    await chat.text()
    const turns = await waitFor(async () => {
      const current = turnsOf(host.harness)
      return current.length === 1 && current[0]?.outcome === 'completed' ? current : undefined
    }, 8_000, '当前轮完成')
    const events = turns[0]!.events
    // steering 不新增 turn/start。
    assert.equal(events.filter((event) => event.type === 'turn/start').length, 1)
    const users = events.filter((event) => event.type === 'user/message')
    assert.equal(users.length, 2)
    assert.equal(users[1]?.data.source, 'steer')
    assert.equal(users[1]?.data.content, 'steer-now')
    // steer 在工具调用前写入历史；临时上下文紧跟工具结果。
    assert.equal(requests.length, 2)
    const messages = requests[1]!.messages
    assert.deepEqual(messages.map((message) => message.role), ['system', 'user', 'user', 'assistant', 'tool', 'user'])
    assert.equal(messages[1]!.content, 'start')
    assert.equal(messages[2]!.content, 'steer-now')
    assert.equal(messages[3]!.toolCalls?.[0]?.callId, 'call-todo')
    assert.equal(messages[4]!.toolCallId, 'call-todo')
    assert.match(String(messages[5]!.content), /^\[Harness context\]\n/)

    // 轮结束之后 steering 明确失败。
    const late = await fetch(`${host.url}/api/session/steer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'too-late' }),
    })
    assert.equal(late.status, 409)
    assert.match(((await late.json()) as { error: string }).error, /no running turn/)
  } finally {
    await host.close()
  }
})

test('3) fork atSeq：轮次中间切出的前缀一致，不带 atSeq 保持轮次边界', async () => {
  const factory: ProviderFactory = () => ({
    async *stream() {
      yield { type: 'text-delta', text: 'reply' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const host = await boot(factory)
  try {
    for (const message of ['one', 'two']) {
      const response = await fetch(`${host.url}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message }),
      })
      await response.text()
    }
    const source = host.harness.sessionId
    // 会话文件写入是异步批量的：读前缀前先 flush，读到的才是完整日志。
    await host.harness.ctx.sessionPersistence.flush()
    const events = await readSessionEvents(host.home, source)
    // 第一轮里的 assistant/message：典型的轮次中间切点。
    const midIndex = events.findIndex((event) => event.type === 'assistant/message')
    assert.ok(midIndex > 0)
    const midSeq = events[midIndex]!.seq
    assert.equal(midSeq, midIndex)

    const forkedResponse = await fetch(`${host.url}/api/session/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: source, atSeq: midSeq }),
    })
    assert.equal(forkedResponse.status, 200)
    const forked = await forkedResponse.json() as { sessionId: string; forkedFrom: string; atSeq: number }
    assert.equal(forked.forkedFrom, source)
    assert.equal(forked.atSeq, midSeq)

    const forkedEvents = await readSessionEvents(host.home, forked.sessionId)
    assert.equal(forkedEvents.length, midSeq + 1)
    assert.deepEqual(
      forkedEvents.map((event) => ({ seq: event.seq, type: event.type, data: event.data })),
      events.slice(0, midSeq + 1).map((event) => ({ seq: event.seq, type: event.type, data: event.data })),
    )
    // 子会话记录继承标记在 header 里。
    const header = JSON.parse((await readFile(join(host.home, 'sessions', `${forked.sessionId}.jsonl`), 'utf8')).split('\n')[0]!) as {
      meta: { forkedFrom?: string; inheritedEventCount?: number }
    }
    assert.equal(header.meta.forkedFrom, source)
    assert.equal(header.meta.inheritedEventCount, midSeq + 1)

    // 不带 atSeq：复制到最后一个 turn/end，不带后续尾部。
    let expected = events.length
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (events[index]!.type === 'turn/end') {
        expected = index + 1
        break
      }
    }
    const boundary = await (await fetch(`${host.url}/api/session/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: source }),
    })).json() as { sessionId: string }
    const boundaryEvents = await readSessionEvents(host.home, boundary.sessionId)
    assert.equal(boundaryEvents.length, expected)
    assert.deepEqual(boundaryEvents.map((event) => event.seq), events.slice(0, expected).map((event) => event.seq))

    // 不存在的事件与未知会话都被拒绝。
    const tooFar = await fetch(`${host.url}/api/session/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: source, atSeq: events.length }),
    })
    assert.equal(tooFar.status, 400)
    const missing = await fetch(`${host.url}/api/session/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'session-does-not-exist' }),
    })
    assert.equal(missing.status, 404)
  } finally {
    await host.close()
  }
})
