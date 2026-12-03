/**
 * JSON-RPC stdio server 的契约测试：用双工流直接驱动 `createRpcServer`，模型侧
 * 全部是脚本化 provider，不联网、不读用户目录。
 *
 * 覆盖：正常 run 的通知与结果、并发 run 的稳定错误码、cancel 后可继续、非法
 * JSON/未知方法/参数错误不崩、shutdown 与 EOF 都会释放 harness。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createHarness } from '@new-harness/base'
import type { Harness, HarnessOptions } from '@new-harness/base'
import type { ProviderFactory } from '@new-harness/llm'
import type { ToolDefinition } from '@new-harness/tools'
import { createRpcServer, RPC_ERROR_CODES } from '../src/index.ts'
import type { RpcEvent, RpcServer } from '../src/index.ts'

/** 服务端写出的一条消息；字段按 JSON-RPC 2.0 与本文档的协议表可选。 */
interface ServerMessage {
  /** 协议版本。 */
  readonly jsonrpc?: string
  /** 请求 id；通知没有。 */
  readonly id?: unknown
  /** 通知方法名（`ready` / `event`）。 */
  readonly method?: string
  /** 通知参数。 */
  readonly params?: unknown
  /** 成功响应。 */
  readonly result?: unknown
  /** 失败响应。 */
  readonly error?: { readonly code: number; readonly message: string }
}

/** 等待中的消息条件。 */
interface Waiter {
  /** 命中条件。 */
  readonly predicate: (message: ServerMessage) => boolean
  /** 命中后结算。 */
  readonly resolve: (message: ServerMessage) => void
}

/** 一个测试连接：双工流 + 已解析的服务端消息。 */
interface Connection {
  /** 服务端句柄。 */
  readonly server: RpcServer
  /** 客户端写入端。 */
  readonly input: PassThrough
  /** 服务端读出端。 */
  readonly output: PassThrough
  /** 到目前为止收到的全部消息，按到达顺序。 */
  readonly messages: ServerMessage[]
  /**
   * 发一条请求。
   * @param message - 完整请求对象。
   */
  send(message: unknown): void
  /**
   * 发一行原始文本。
   * @param text - 不经 JSON 序列化的内容。
   */
  sendRaw(text: string): void
  /**
   * 等第一条满足条件的消息；已到达的也算。
   * @param predicate - 消息条件。
   * @returns 命中的消息。
   */
  waitFor(predicate: (message: ServerMessage) => boolean): Promise<ServerMessage>
  /** 到目前为止收到的全部 `event` 参数。 */
  events(): RpcEvent[]
  /** 释放服务端；幂等。 */
  close(): Promise<void>
}

/** 建一个临时 cwd 与 home。 */
async function dirs(): Promise<{ cwd: string; home: string }> {
  return {
    cwd: await mkdtemp(join(tmpdir(), 'harness-rpc-cwd-')),
    home: await mkdtemp(join(tmpdir(), 'harness-rpc-home-')),
  }
}

/**
 * 启动一个 server 并把输出解析成消息。
 * @param options - harness 选项与可选的工厂替换。
 * @returns 测试连接。
 */
async function connect(
  options: { harnessOptions?: HarnessOptions; buildHarness?: (options: HarnessOptions) => Promise<Harness> } = {},
): Promise<Connection> {
  const input = new PassThrough()
  const output = new PassThrough()
  const messages: ServerMessage[] = []
  const waiters: Waiter[] = []
  let buffered = ''
  output.setEncoding('utf8')
  output.on('data', (chunk: string) => {
    buffered += chunk
    let boundary = buffered.indexOf('\n')
    while (boundary >= 0) {
      const line = buffered.slice(0, boundary)
      buffered = buffered.slice(boundary + 1)
      if (line.trim() !== '') {
        const message = JSON.parse(line) as ServerMessage
        messages.push(message)
        for (const waiter of [...waiters]) {
          if (!waiter.predicate(message)) continue
          waiters.splice(waiters.indexOf(waiter), 1)
          waiter.resolve(message)
        }
      }
      boundary = buffered.indexOf('\n')
    }
  })
  const server = await createRpcServer({ input, output, ...options })
  return {
    server,
    input,
    output,
    messages,
    send(message: unknown): void {
      input.write(`${JSON.stringify(message)}\n`)
    },
    sendRaw(text: string): void {
      input.write(`${text}\n`)
    },
    waitFor(predicate: (message: ServerMessage) => boolean): Promise<ServerMessage> {
      const existing = messages.find(predicate)
      if (existing !== undefined) return Promise.resolve(existing)
      return new Promise<ServerMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = waiters.findIndex((entry) => entry.resolve === settle)
          if (index >= 0) waiters.splice(index, 1)
          reject(new Error('timed out waiting for a matching server message'))
        }, 5000)
        const settle = (message: ServerMessage): void => {
          clearTimeout(timer)
          resolve(message)
        }
        waiters.push({ predicate, resolve: settle })
      })
    },
    events(): RpcEvent[] {
      const events: RpcEvent[] = []
      for (const message of messages) {
        if (message.method === 'event') events.push(message.params as RpcEvent)
      }
      return events
    },
    async close(): Promise<void> {
      await server.dispose()
    },
  }
}

/** 把响应里的 result 读成对象；断言它是对象。 */
function resultOf(message: ServerMessage): Record<string, unknown> {
  assert.equal(message.error, undefined, `expected a result, got error ${JSON.stringify(message.error)}`)
  const result = message.result
  assert.equal(typeof result, 'object')
  assert.notEqual(result, null)
  return result as Record<string, unknown>
}

/** 回显工具：只回 `echo:<text>`，不碰文件。 */
function echoTool(): ToolDefinition {
  return {
    name: 'echo',
    description: 'Echo the given text back; the RPC test uses it to prove tool events.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    execute: (input) => {
      const text = (input as { text?: unknown }).text
      return { content: `echo:${typeof text === 'string' ? text : ''}` }
    },
  }
}

test('1) run 正常：ready 先到，收到 tool/tool-result/delta/done 与最终文本', async () => {
  const { cwd, home } = await dirs()
  let calls = 0
  const factory: ProviderFactory = () => ({
    async *stream() {
      calls += 1
      if (calls === 1) {
        yield { type: 'tool-call', callId: 'c1', name: 'echo', arguments: '{"text":"hi"}' }
        yield { type: 'done', finishReason: 'tool-calls' }
        return
      }
      yield { type: 'text-delta', text: 'final answer' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const connection = await connect({
    harnessOptions: { cwd, home, llmFactory: factory },
    buildHarness: async (options) => {
      const harness = await createHarness(options)
      const scoped = harness.agent.agent.scopedTools
      assert.ok(scoped !== undefined, 'createHarness should mount scoped tools')
      scoped.declare(echoTool())
      return harness
    },
  })
  try {
    const ready = await connection.waitFor((message) => message.method === 'ready')
    assert.equal(connection.messages[0], ready, 'ready must be the first message')
    const readyParams = ready.params as { sessionId?: unknown; home?: unknown }
    assert.equal(typeof readyParams.sessionId, 'string')
    assert.equal(readyParams.home, home)

    connection.send({ jsonrpc: '2.0', id: 1, method: 'run', params: { prompt: 'hi' } })
    const response = await connection.waitFor((message) => message.id === 1)
    const result = resultOf(response)
    assert.equal(result.content, 'final answer')
    assert.equal(result.sessionId, readyParams.sessionId)

    const events = connection.events()
    assert.deepEqual(events.map((event) => event.type), ['tool', 'tool-result', 'delta', 'done'])
    assert.deepEqual(events[0], { type: 'tool', name: 'echo' })
    assert.deepEqual(events[1], { type: 'tool-result', content: 'echo:hi', isError: false })
    assert.deepEqual(events[2], { type: 'delta', text: 'final answer' })
    assert.deepEqual(events[3], { type: 'done' })
  } finally {
    await connection.close()
  }
})

test('2) 并发 run 回 -32001，第一个 run 不受影响', async () => {
  const { cwd, home } = await dirs()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let started!: () => void
  const startedOnce = new Promise<void>((resolve) => {
    started = resolve
  })
  let calls = 0
  const factory: ProviderFactory = () => ({
    async *stream() {
      calls += 1
      if (calls === 1) {
        started()
        await gate
        yield { type: 'text-delta', text: 'first' }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      yield { type: 'text-delta', text: 'second' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const connection = await connect({ harnessOptions: { cwd, home, llmFactory: factory } })
  try {
    connection.send({ jsonrpc: '2.0', id: 1, method: 'run', params: { prompt: 'one' } })
    await startedOnce
    connection.send({ jsonrpc: '2.0', id: 2, method: 'run', params: { prompt: 'two' } })
    const busy = await connection.waitFor((message) => message.id === 2)
    assert.equal(busy.error?.code, RPC_ERROR_CODES.runInProgress)
    assert.match(busy.error?.message ?? '', /already in progress/)

    release()
    const first = await connection.waitFor((message) => message.id === 1)
    assert.equal(resultOf(first).content, 'first')
  } finally {
    await connection.close()
  }
})

test('3) cancel 回 cancelled，被取消的 run 回 cancelled 且之后可继续 run', async () => {
  const { cwd, home } = await dirs()
  let started!: () => void
  const startedOnce = new Promise<void>((resolve) => {
    started = resolve
  })
  let calls = 0
  const factory: ProviderFactory = () => ({
    async *stream(_request, signal) {
      calls += 1
      if (calls === 1) {
        yield { type: 'text-delta', text: 'partial' }
        started()
        await new Promise<void>((resolve) => {
          if (signal?.aborted === true) {
            resolve()
            return
          }
          signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        yield { type: 'aborted', code: 'ABORTED', message: 'cancelled by client' }
        return
      }
      yield { type: 'text-delta', text: 'second run' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const connection = await connect({ harnessOptions: { cwd, home, llmFactory: factory } })
  try {
    connection.send({ jsonrpc: '2.0', id: 10, method: 'cancel' })
    const idleCancel = await connection.waitFor((message) => message.id === 10)
    assert.deepEqual(idleCancel.result, { cancelled: false })

    connection.send({ jsonrpc: '2.0', id: 11, method: 'run', params: { prompt: 'first' } })
    await startedOnce
    connection.send({ jsonrpc: '2.0', id: 12, method: 'cancel' })
    const cancel = await connection.waitFor((message) => message.id === 12)
    assert.deepEqual(cancel.result, { cancelled: true })

    const cancelled = await connection.waitFor((message) => message.id === 11)
    assert.deepEqual(cancelled.result, { cancelled: true })
    // 取消不是失败：不发 error，也不发 done。
    assert.equal(connection.events().some((event) => event.type === 'error'), false)
    assert.equal(connection.events().some((event) => event.type === 'done'), false)

    connection.send({ jsonrpc: '2.0', id: 13, method: 'run', params: { prompt: 'again' } })
    const next = await connection.waitFor((message) => message.id === 13)
    assert.equal(resultOf(next).content, 'second run')
    assert.equal(connection.events().some((event) => event.type === 'done'), true)
  } finally {
    await connection.close()
  }
})

test('4) 非法 JSON 回 -32700（id 为 null），进程不崩且后续请求仍可用', async () => {
  const { cwd, home } = await dirs()
  const factory: ProviderFactory = () => ({
    async *stream() {
      yield { type: 'text-delta', text: 'still alive' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const connection = await connect({ harnessOptions: { cwd, home, llmFactory: factory } })
  try {
    connection.sendRaw('{ this is not json')
    const parseError = await connection.waitFor(
      (message) => message.error !== undefined && message.error.code === RPC_ERROR_CODES.parseError,
    )
    assert.equal(parseError.id, null)

    // Windows 管道可能带 UTF-8 BOM：带 BOM 的合法请求仍要被接受。
    connection.sendRaw(
      `\uFEFF${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'run', params: { prompt: 'hi' } })}`,
    )
    const response = await connection.waitFor((message) => message.id === 1)
    assert.equal(resultOf(response).content, 'still alive')
  } finally {
    await connection.close()
  }
})

test('5) 未知方法 -32601、参数错误 -32602、版本不对 -32600，且都没启动 run', async () => {
  const { cwd, home } = await dirs()
  let calls = 0
  const factory: ProviderFactory = () => ({
    async *stream() {
      calls += 1
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const connection = await connect({ harnessOptions: { cwd, home, llmFactory: factory } })
  try {
    connection.send({ jsonrpc: '2.0', id: 1, method: 'nope' })
    const unknown = await connection.waitFor((message) => message.id === 1)
    assert.equal(unknown.error?.code, RPC_ERROR_CODES.methodNotFound)
    assert.match(unknown.error?.message ?? '', /unknown method "nope"/)

    connection.send({ jsonrpc: '2.0', id: 2, method: 'run', params: {} })
    const missingPrompt = await connection.waitFor((message) => message.id === 2)
    assert.equal(missingPrompt.error?.code, RPC_ERROR_CODES.invalidParams)

    connection.send({ jsonrpc: '2.0', id: 3, method: 'run' })
    const noParams = await connection.waitFor((message) => message.id === 3)
    assert.equal(noParams.error?.code, RPC_ERROR_CODES.invalidParams)

    connection.send({ jsonrpc: '2.0', id: 4, method: 'run', params: { prompt: '   ' } })
    const blankPrompt = await connection.waitFor((message) => message.id === 4)
    assert.equal(blankPrompt.error?.code, RPC_ERROR_CODES.invalidParams)

    connection.send({ jsonrpc: '1.0', id: 5, method: 'run', params: { prompt: 'hi' } })
    const wrongVersion = await connection.waitFor((message) => message.id === 5)
    assert.equal(wrongVersion.error?.code, RPC_ERROR_CODES.invalidRequest)

    assert.equal(calls, 0, 'none of the rejected requests may start a run')
  } finally {
    await connection.close()
  }
})

test('6) run 失败：先发 error 通知，再回 -32000', async () => {
  const { cwd, home } = await dirs()
  const factory: ProviderFactory = () => ({
    async *stream() {
      yield { type: 'error', code: 'PROVIDER_ERROR', message: 'provider exploded' }
    },
  })
  const connection = await connect({ harnessOptions: { cwd, home, llmFactory: factory } })
  try {
    connection.send({ jsonrpc: '2.0', id: 1, method: 'run', params: { prompt: 'hi' } })
    const response = await connection.waitFor((message) => message.id === 1)
    assert.equal(response.error?.code, RPC_ERROR_CODES.runFailed)
    assert.match(response.error?.message ?? '', /provider exploded/)

    const errors = connection.events().filter((event) => event.type === 'error')
    assert.equal(errors.length, 1, 'agent/error must not be reported twice')
    assert.match((errors[0] as { message?: string }).message ?? '', /provider exploded/)
    assert.equal(connection.events().some((event) => event.type === 'done'), false)
  } finally {
    await connection.close()
  }
})

test('7) shutdown 回 { ok: true } 后释放 harness 并关闭输出', async () => {
  const { cwd, home } = await dirs()
  let disposed = 0
  const factory: ProviderFactory = () => ({
    async *stream() {
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const connection = await connect({
    harnessOptions: { cwd, home, llmFactory: factory },
    buildHarness: async (options) => {
      const harness = await createHarness(options)
      const original = harness.dispose
      harness.dispose = async () => {
        disposed += 1
        await original()
      }
      return harness
    },
  })
  await connection.waitFor((message) => message.method === 'ready')
  connection.send({ jsonrpc: '2.0', id: 1, method: 'shutdown' })
  const response = await connection.waitFor((message) => message.id === 1)
  assert.deepEqual(response.result, { ok: true })
  await connection.server.closed
  assert.equal(disposed, 1)
  assert.equal(connection.output.writableEnded, true)
})

test('8) 审批缺省拒绝，调用方给了 approve 才放行', async () => {
  const { cwd, home } = await dirs()
  const factory: ProviderFactory = () => ({
    async *stream() {
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const captured: HarnessOptions[] = []
  const connection = await connect({
    harnessOptions: { cwd, home, llmFactory: factory },
    buildHarness: async (options) => {
      captured.push(options)
      return await createHarness(options)
    },
  })
  try {
    await connection.waitFor((message) => message.method === 'ready')
    assert.equal(captured.length, 1)
    const approve = captured[0]?.approve
    assert.equal(typeof approve, 'function', 'the server must install a default approver')
    assert.equal(await approve?.({ command: 'echo hi', cwd }), false)
  } finally {
    await connection.close()
  }

  const allowed: HarnessOptions[] = []
  const allowedConnection = await connect({
    harnessOptions: { cwd, home, llmFactory: factory, approve: async () => true },
    buildHarness: async (options) => {
      allowed.push(options)
      return await createHarness(options)
    },
  })
  try {
    await allowedConnection.waitFor((message) => message.method === 'ready')
    assert.equal(await allowed[0]?.approve?.({ command: 'echo hi', cwd }), true)
  } finally {
    await allowedConnection.close()
  }
})

test('9) stdin EOF 也会释放 harness（无需 shutdown）', async () => {
  const { cwd, home } = await dirs()
  let disposed = 0
  const factory: ProviderFactory = () => ({
    async *stream() {
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const connection = await connect({
    harnessOptions: { cwd, home, llmFactory: factory },
    buildHarness: async (options) => {
      const harness = await createHarness(options)
      const original = harness.dispose
      harness.dispose = async () => {
        disposed += 1
        await original()
      }
      return harness
    },
  })
  await connection.waitFor((message) => message.method === 'ready')
  connection.input.end()
  await connection.server.closed
  assert.equal(disposed, 1)
  assert.equal(connection.output.writableEnded, true)
})
