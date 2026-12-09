/**
 * `self_modify` 控制通道的重试契约。
 *
 * supervisor 短暂不在（连接被拒）时重试到成功；对端已经给出 HTTP 应答时不重试；
 * 重试用尽后把尝试次数与最后一次原因原文交回。`keep` / `cancel` 走同一条通道。
 *
 * 「连接被拒」用真实的 fetch 失败对象：先对一个刚关掉的端口发一次请求，捕获它
 * 抛出的错误，再让桩 fetch 在头几次直接抛出同一个错误，之后转给真实 fetch。
 * 这样重试判定面对的是真实的网络错误，不是自己编的字符串。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { SelfModifyTool } from '../src/index.ts'

/** 一次控制面请求的记录。 */
interface RecordedCall {
  /** 请求路径。 */
  readonly path: string
  /** 解析后的 JSON 体。 */
  readonly body: unknown
}

/**
 * 取一个真实的连接被拒错误。
 * @returns fetch 抛出的错误。
 */
async function refusalError(): Promise<Error> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  await new Promise<void>((resolve) => server.close(() => resolve()))
  try {
    // 端口已关闭：这次请求必然被拒，错误对象是真实网络栈给出的。
    await fetch(`http://127.0.0.1:${port}/self-modify`, { method: 'POST', body: '{}' })
  } catch (error) {
    assert.ok(error instanceof Error)
    return error
  }
  throw new Error('expected the closed port to refuse the connection')
}

/**
 * 启动一个假 supervisor 控制面。
 * @param status - 应答的 HTTP 状态码。
 * @param body - 应答的 JSON 体。
 * @returns 地址、收到的请求与关闭函数。
 */
async function fakeSupervisor(status: number, body: unknown): Promise<{
  url: string
  calls: RecordedCall[]
  close: () => Promise<void>
}> {
  const calls: RecordedCall[] = []
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      calls.push({ path: request.url ?? '', body: text === '' ? undefined : JSON.parse(text) as unknown })
      response.writeHead(status, { 'content-type': 'application/json', connection: 'close' })
      response.end(JSON.stringify(body))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/**
 * 在指定的 supervisor 地址上挂载工具，可选地让前几次 fetch 直接失败。
 * @param url - supervisor 控制面地址。
 * @param failures - 头几次 fetch 抛出的错误；给空数组时不替换 fetch。
 * @returns 执行器、剩余桩失败次数与清理函数。
 */
async function boot(url: string, failures: readonly Error[] = []) {
  const previousUrl = process.env.HARNESS_SUPERVISOR_URL
  const originalFetch = globalThis.fetch
  const pending = [...failures]
  if (failures.length > 0) {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const failure = pending.shift()
      if (failure !== undefined) throw failure
      return await originalFetch(input, init)
    }) as typeof fetch
  }
  process.env.HARNESS_SUPERVISOR_URL = url
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  new SelfModifyTool(ctx)
  const run = async (name: string, input: unknown = {}) => {
    const execution = await ctx.tools.execute([{ callId: 'c1', name, arguments: JSON.stringify(input) }])
    return execution.results[0]!
  }
  const dispose = async (): Promise<void> => {
    globalThis.fetch = originalFetch
    if (previousUrl === undefined) delete process.env.HARNESS_SUPERVISOR_URL
    else process.env.HARNESS_SUPERVISOR_URL = previousUrl
    await ctx.fiber.dispose()
  }
  return { run, remainingFailures: () => pending.length, dispose }
}

/** 候选就绪的应答体。 */
const CANDIDATE = {
  worktree: { id: 'wt-1' },
  kind: 'world',
  build: { releaseId: 'rel-1', durationMs: 12 },
  candidate: { id: 'cand-1', previewUrl: 'http://127.0.0.1:1/preview' },
}

test('1) 连接被拒两次后重试到成功，指令原样重发', async () => {
  const supervisor = await fakeSupervisor(200, CANDIDATE)
  const refused = await refusalError()
  const { run, remainingFailures, dispose } = await boot(supervisor.url, [refused, refused])
  try {
    const result = await run('self_modify', { instruction: 'rename the title' })
    assert.equal(result.isError, false)
    assert.equal(remainingFailures(), 0)
    assert.equal(supervisor.calls.length, 1)
    assert.equal(supervisor.calls[0]?.path, '/self-modify')
    assert.deepEqual(supervisor.calls[0]?.body, { instruction: 'rename the title' })
    assert.match(result.content, /cand-1/)
  } finally {
    await dispose()
    await supervisor.close()
  }
})

test('2) 网络失败重试一次后拿到 HTTP 拒绝，拒绝本身不再重试', async () => {
  const supervisor = await fakeSupervisor(409, { error: { code: 'busy', message: 'a candidate is already building' } })
  const refused = await refusalError()
  const { run, dispose } = await boot(supervisor.url, [refused])
  try {
    const result = await run('self_modify', { instruction: 'x' })
    assert.equal(result.isError, true)
    // 第一次网络失败重试，第二次到达 supervisor 并拿到 409；409 不再重试。
    assert.equal(supervisor.calls.length, 1)
    assert.match(result.content, /supervisor refused \(busy\): a candidate is already building/)
  } finally {
    await dispose()
    await supervisor.close()
  }
})

test('3) 控制面明确拒绝时不重试，错误原文交回模型', async () => {
  const supervisor = await fakeSupervisor(409, { error: { code: 'busy', message: 'a candidate is already building' } })
  const { run, dispose } = await boot(supervisor.url)
  try {
    const result = await run('self_modify', { instruction: 'x' })
    assert.equal(result.isError, true)
    assert.equal(supervisor.calls.length, 1)
    assert.match(result.content, /supervisor refused \(busy\): a candidate is already building/)
  } finally {
    await dispose()
    await supervisor.close()
  }
})

test('4) 重试用尽报出尝试次数与最后一次原因，不吞成成功', async () => {
  const supervisor = await fakeSupervisor(200, CANDIDATE)
  const refused = await refusalError()
  const { run, remainingFailures, dispose } = await boot(supervisor.url, [refused, refused, refused, refused])
  try {
    const result = await run('self_modify', { instruction: 'x' })
    assert.equal(result.isError, true)
    // 三次尝试都用掉了；第四次不应发生。
    assert.equal(remainingFailures(), 1)
    assert.equal(supervisor.calls.length, 0)
    assert.match(result.content, /cannot reach supervisor at .* after 3 attempt\(s\)/)
  } finally {
    await dispose()
    await supervisor.close()
  }
})

test('5) keep / cancel 同样重试，路径各自正确', async () => {
  const supervisor = await fakeSupervisor(200, { current: { name: 'world-a', releaseId: 'rel-1' } })
  const refused = await refusalError()
  const { run, dispose } = await boot(supervisor.url, [refused, refused])
  try {
    const kept = await run('self_modify_keep')
    assert.equal(kept.isError, false)
    assert.equal(supervisor.calls.length, 1)
    assert.equal(supervisor.calls[0]?.path, '/candidate/keep')

    const cancelled = await run('self_modify_cancel')
    assert.equal(cancelled.isError, false)
    assert.equal(supervisor.calls.length, 2)
    assert.equal(supervisor.calls[1]?.path, '/candidate/cancel')
  } finally {
    await dispose()
    await supervisor.close()
  }
})

test('6) supervisor 完全不在时对真实连接失败有限重试后失败', async () => {
  const supervisor = await fakeSupervisor(200, CANDIDATE)
  const url = supervisor.url
  await supervisor.close()
  const { run, dispose } = await boot(url)
  try {
    const result = await run('self_modify_keep')
    assert.equal(result.isError, true)
    assert.match(result.content, /after 3 attempt\(s\)/)
  } finally {
    await dispose()
  }
})
