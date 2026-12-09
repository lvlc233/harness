/**
 * `self_modify` 控制通道的契约：网络重试、409 冲突读回、超时与真实状态。
 *
 * 三类结局各有用例：
 * - 连接被拒（真实网络错误）：有限重试，用尽后原文交回；
 * - 服务端已处理但响应丢失：重试拿到 409，读 `/status` + `/candidate` 给出
 *   `candidate-exists` / `applied`，并且**不再发第二次写请求**；
 * - 超时：不重试，错误原文交回（重发可能重复建候选）。
 *
 * 「连接被拒」用真实的 fetch 失败对象：先对一个刚关掉的端口发一次请求，捕获它
 * 抛出的错误，再让桩 fetch 抛出同一个错误。这样判定面对的是真实网络错误。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { CONTROL_TIMEOUT_MS, SelfModifyTool } from '../src/index.ts'

/** 一次控制面请求的记录。 */
interface RecordedCall {
  /** HTTP 方法。 */
  readonly method: string
  /** 请求路径。 */
  readonly path: string
  /** 解析后的 JSON 体。 */
  readonly body: unknown
}

/** 假 supervisor 里的状态；与真 supervisor 同形的关键字段。 */
interface FakeState {
  current: { name: string; releaseId: string }
  candidate?: {
    id: string
    kind: 'world'
    url: string
    previewUrl: string
    release: { releaseId: string }
  }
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
 * 启动一个假 supervisor 控制面，带真实的冲突语义。
 *
 * `/self-modify` 在已有候选时回 409 `candidate-exists`；keep/cancel 在没有候选时
 * 回 409 `no-candidate`。`/status` 与 `/candidate` 读回当前状态。
 * @param initial - 初始状态。
 * @returns 地址、状态、收到的请求与关闭函数。
 */
async function fakeSupervisor(initial: FakeState): Promise<{
  url: string
  state: FakeState
  calls: RecordedCall[]
  close: () => Promise<void>
}> {
  const state: FakeState = { ...initial }
  const calls: RecordedCall[] = []
  const send = (response: ServerResponse, status: number, body: unknown): void => {
    response.writeHead(status, { 'content-type': 'application/json', connection: 'close' })
    response.end(JSON.stringify(body))
  }
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      const path = request.url ?? '/'
      const method = request.method ?? 'GET'
      calls.push({ method, path, body: text === '' ? undefined : JSON.parse(text) as unknown })
      if (method === 'GET' && path === '/status') {
        send(response, 200, {
          state: {
            current: state.current,
            previous: null,
            ...(state.candidate === undefined ? {} : { candidate: state.candidate }),
          },
        })
        return
      }
      if (method === 'GET' && path === '/candidate') {
        send(response, 200, { candidate: state.candidate ?? null })
        return
      }
      if (method === 'POST' && path === '/self-modify') {
        if (state.candidate !== undefined) {
          send(response, 409, { error: { code: 'candidate-exists', message: `candidate ${state.candidate.id} is already preparing` } })
          return
        }
        state.candidate = {
          id: 'cand-1',
          kind: 'world',
          url: 'http://127.0.0.1:9/hostd',
          previewUrl: 'http://127.0.0.1:9/preview',
          release: { releaseId: 'rel-1' },
        }
        send(response, 200, {
          worktree: { id: 'wt-1' },
          kind: 'world',
          build: { releaseId: 'rel-1', durationMs: 12 },
          candidate: state.candidate,
        })
        return
      }
      if (method === 'POST' && path === '/candidate/keep') {
        if (state.candidate === undefined) {
          send(response, 409, { error: { code: 'no-candidate', message: 'no candidate is preparing' } })
          return
        }
        state.current = { name: 'candidate-world', releaseId: state.candidate.release.releaseId }
        state.candidate = undefined
        send(response, 200, { current: state.current })
        return
      }
      if (method === 'POST' && path === '/candidate/cancel') {
        if (state.candidate === undefined) {
          send(response, 409, { error: { code: 'no-candidate', message: 'no candidate is preparing' } })
          return
        }
        state.candidate = undefined
        send(response, 200, { cancelled: true })
        return
      }
      send(response, 400, { error: { code: 'invalid-request', message: `no route for ${method} ${path}` } })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    calls,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/**
 * 在指定的 supervisor 地址上挂载工具，并可选注入 fetch 故障。
 *
 * `plan` 按「下一次 fetch」消费：`refuse` 直接抛出真实连接被拒错误；`lose` 先把
 * 请求真的发到 supervisor，再抛出同一个错误——这就是“服务端已处理、响应丢了”。
 * @param url - supervisor 控制面地址。
 * @param plan - 依次对 fetch 施加的故障。
 * @returns 执行器、剩余故障数、fetch 次数与清理函数。
 */
async function boot(url: string, plan: readonly ('refuse' | 'lose')[] = []) {
  const previousUrl = process.env.HARNESS_SUPERVISOR_URL
  const originalFetch = globalThis.fetch
  const pending = [...plan]
  let fetches = 0
  if (plan.length > 0) {
    const refused = await refusalError()
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      fetches += 1
      const action = pending.shift()
      if (action === 'refuse') throw refused
      if (action === 'lose') {
        // 真发出去（服务端会处理并改变状态），然后丢掉响应。
        await originalFetch(input, init)
        throw refused
      }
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
  return { run, remainingFailures: () => pending.length, fetches: () => fetches, dispose }
}

/** 初始状态：有一个 current world，没有候选。 */
function emptyState(): FakeState {
  return { current: { name: 'world-a', releaseId: 'rel-0' } }
}

/**
 * 解析工具返回的 JSON。
 * @param content - 工具内容。
 * @returns 解析结果。
 */
function payload(content: string): any {
  return JSON.parse(content) as any
}

test('1) 连接被拒两次后重试到成功，指令原样重发', async () => {
  const supervisor = await fakeSupervisor(emptyState())
  const { run, remainingFailures, dispose } = await boot(supervisor.url, ['refuse', 'refuse'])
  try {
    const result = await run('self_modify', { instruction: 'rename the title' })
    assert.equal(result.isError, false)
    assert.equal(remainingFailures(), 0)
    assert.equal(supervisor.calls.filter((call) => call.path === '/self-modify').length, 1)
    assert.deepEqual(supervisor.calls.find((call) => call.path === '/self-modify')?.body, {
      instruction: 'rename the title',
    })
    assert.match(result.content, /cand-1/)
  } finally {
    await dispose()
    await supervisor.close()
  }
})

test('2) 响应丢失：重试拿到 409 后读状态返回 candidate-exists，不重复建候选', async () => {
  const supervisor = await fakeSupervisor(emptyState())
  // 第一次 /self-modify 已被 supervisor 处理（候选建好），但响应丢了。
  const { run, dispose } = await boot(supervisor.url, ['lose'])
  try {
    const result = await run('self_modify', { instruction: 'change the hero copy' })
    const body = payload(result.content)
    assert.equal(result.isError, false)
    assert.equal(body.outcome, 'candidate-exists')
    assert.equal(body.candidate.candidateId, 'cand-1')
    assert.equal(body.candidate.releaseId, 'rel-1')
    assert.equal(body.conflict.status, 409)
    assert.equal(body.conflict.code, 'candidate-exists')
    // 只有第一次真正创建了候选；重试的第二发被 supervisor 的 candidate-exists 拒绝，
    // 409 之后不再发写请求，所以状态里始终只有一个候选。
    assert.equal(supervisor.calls.filter((call) => call.path === '/self-modify').length, 2)
    assert.equal(supervisor.state.candidate?.id, 'cand-1')
    assert.equal(supervisor.state.current.releaseId, 'rel-0')
  } finally {
    await dispose()
    await supervisor.close()
  }
})

test('3) keep 响应丢失：重试 409 后读状态证明已生效（current 就是该候选）', async () => {
  const supervisor = await fakeSupervisor(emptyState())
  const { run, dispose } = await boot(supervisor.url)
  try {
    const created = await run('self_modify', { instruction: 'x' })
    assert.equal(created.isError, false)
    // 安装“keep 已处理但响应丢失”：只影响下一次 POST。
    const originalFetch = globalThis.fetch
    const refused = await refusalError()
    let lost = false
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!lost && init?.method === 'POST') {
        lost = true
        await originalFetch(input, init)
        throw refused
      }
      return await originalFetch(input, init)
    }) as typeof fetch
    try {
      const kept = await run('self_modify_keep')
      const body = payload(kept.content)
      assert.equal(kept.isError, false)
      assert.equal(body.outcome, 'applied')
      assert.equal(body.conflict.code, 'no-candidate')
      assert.equal(supervisor.state.current.releaseId, 'rel-1')
      assert.equal(supervisor.state.candidate, undefined)
    } finally {
      globalThis.fetch = originalFetch
    }
  } finally {
    await dispose()
    await supervisor.close()
  }
})

test('4) cancel 响应丢失：重试 409 后读状态返回 applied', async () => {
  const supervisor = await fakeSupervisor(emptyState())
  const { run, dispose } = await boot(supervisor.url)
  try {
    assert.equal((await run('self_modify', { instruction: 'x' })).isError, false)
    const originalFetch = globalThis.fetch
    const refused = await refusalError()
    let lost = false
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!lost && init?.method === 'POST') {
        lost = true
        await originalFetch(input, init)
        throw refused
      }
      return await originalFetch(input, init)
    }) as typeof fetch
    try {
      const cancelled = await run('self_modify_cancel')
      const body = payload(cancelled.content)
      assert.equal(cancelled.isError, false)
      assert.equal(body.outcome, 'applied')
      assert.equal(supervisor.state.candidate, undefined)
    } finally {
      globalThis.fetch = originalFetch
    }
  } finally {
    await dispose()
    await supervisor.close()
  }
})

test('5) 409 但读回来没有候选：outcome unknown，不重发写请求', async () => {
  const supervisor = await fakeSupervisor(emptyState())
  const { run, dispose } = await boot(supervisor.url)
  try {
    // 没有候选却调 keep：supervisor 回 409 no-candidate，状态读回也没有候选。
    const result = await run('self_modify_keep')
    const body = payload(result.content)
    assert.equal(result.isError, true)
    assert.equal(body.outcome, 'unknown')
    assert.equal(body.candidate, null)
    assert.equal(body.conflict.code, 'no-candidate')
    assert.equal(supervisor.calls.filter((call) => call.path === '/candidate/keep').length, 1)
  } finally {
    await dispose()
    await supervisor.close()
  }
})

test('6) 400 拒绝：网络失败重试后按 refusal 原文报出，不当成“已发生”', async () => {
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    request.on('data', () => undefined)
    request.on('end', () => {
      response.writeHead(400, { 'content-type': 'application/json', connection: 'close' })
      response.end(JSON.stringify({ error: { code: 'invalid-request', message: 'self-modify needs a non-empty instruction' } }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  const { run, dispose } = await boot(`http://127.0.0.1:${port}`, ['refuse'])
  try {
    const result = await run('self_modify', { instruction: 'x' })
    assert.equal(result.isError, true)
    assert.match(result.content, /supervisor refused \(invalid-request\): self-modify needs a non-empty instruction/)
  } finally {
    await dispose()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('7) 超时不重试：一次尝试后把原因原文交回', async () => {
  const supervisor = await fakeSupervisor(emptyState())
  const { run, dispose } = await boot(supervisor.url)
  const realFetch = globalThis.fetch
  let attempts = 0
  // TimeoutError 是 AbortSignal.timeout() 抛出后的真实形状；这里直接注入同样的对象。
  const timeout = new Error('The operation was aborted due to timeout')
  timeout.name = 'TimeoutError'
  globalThis.fetch = (async () => {
    attempts += 1
    throw timeout
  }) as typeof fetch
  try {
    const result = await run('self_modify', { instruction: 'x' })
    assert.equal(result.isError, true)
    assert.equal(attempts, 1)
    assert.match(result.content, /cannot reach supervisor at .* after 1 attempt\(s\)/)
    assert.match(result.content, /aborted due to timeout/)
  } finally {
    globalThis.fetch = realFetch
    await dispose()
    await supervisor.close()
  }
})

test('8) 控制面读状态失败时 outcome unknown 且带上读取错误', async () => {
  const supervisor = await fakeSupervisor(emptyState())
  const { run, dispose } = await boot(supervisor.url)
  const realFetch = globalThis.fetch
  const refused = await refusalError()
  let phase = 0
  globalThis.fetch = (async () => {
    phase += 1
    // 第一次（POST keep）拿到 409；随后的 GET /status 读不到。
    if (phase === 1) {
      return new Response(JSON.stringify({ error: { code: 'no-candidate', message: 'no candidate' } }), { status: 409 })
    }
    throw refused
  }) as typeof fetch
  try {
    const result = await run('self_modify_keep')
    const body = payload(result.content)
    assert.equal(result.isError, true)
    assert.equal(body.outcome, 'unknown')
    assert.ok(typeof body.stateError === 'string' && body.stateError !== '')
  } finally {
    globalThis.fetch = realFetch
    await dispose()
    await supervisor.close()
  }
})

test('9) 控制超时覆盖 supervisor 最坏耗时（20min 子 agent + 3min 构建）', () => {
  const childAgentMs = 20 * 60_000
  const buildMs = 3 * 60_000
  assert.ok(
    CONTROL_TIMEOUT_MS >= childAgentMs + buildMs,
    `CONTROL_TIMEOUT_MS ${CONTROL_TIMEOUT_MS} must cover child agent ${childAgentMs} + build ${buildMs}`,
  )
})

test('10) 完全连不上时有限重试后失败', async () => {
  const supervisor = await fakeSupervisor(emptyState())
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
