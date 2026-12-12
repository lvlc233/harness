/**
 * Web 宿主的 SSE 契约：在真实 HTTP 上跑真 harness，覆盖 delta/done 之外的
 * tool、tool-result、approval、error 四类事件。
 *
 * 只有 LLM provider 是测试替身；会话、工具执行、审批 broker 与 HTTP 路由都是
 * 生产实现。审批用 broker + `POST /api/approval` 走一次真实批准。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProviderFactory } from '@new-harness/llm'
import { startWebHost } from '../src/server.ts'
import { makeDistFixture } from './dist-fixture.ts'
import { withJudgeStub } from './judge-stub.ts'

// 测试不构建 studio 壳：用夹具产物让 host 有页面可服务。
process.env.HARNESS_DIST = await makeDistFixture()

/** 一条 SSE 帧。 */
interface SseFrame {
  /** 事件名。 */
  readonly event: string
  /** 已解析的 JSON 数据。 */
  readonly data: Record<string, unknown>
}

/**
 * 创建一个两台机器的临时目录。
 * @returns cwd 与 home。
 */
async function tempDirs(): Promise<{ cwd: string; home: string }> {
  return {
    cwd: await mkdtemp(join(tmpdir(), 'harness-sse-cwd-')),
    home: await mkdtemp(join(tmpdir(), 'harness-sse-home-')),
  }
}

/**
 * 解析一段 SSE block。
 * @param block - 以空行分隔的一段。
 * @returns 帧；没有 data 时为 undefined。
 */
function parseFrame(block: string): SseFrame | undefined {
  let event = 'message'
  const data: string[] = []
  for (const line of block.split('\n')) {
    if (line.startsWith('event: ')) event = line.slice(7)
    else if (line.startsWith('data: ')) data.push(line.slice(6))
  }
  if (data.length === 0) return undefined
  try {
    return { event, data: JSON.parse(data.join('\n')) as Record<string, unknown> }
  } catch {
    return undefined
  }
}

/**
 * 读完一条 chat SSE；每个事件可被异步观察，用来在流中回审批。
 * @param response - `/api/chat` 的响应。
 * @param onEvent - 每帧回调。
 * @returns 收到的全部帧。
 */
async function readChat(
  response: Response,
  onEvent?: (frame: SseFrame) => Promise<void> | void,
): Promise<SseFrame[]> {
  const body = response.body
  if (body === null) throw new Error('chat response has no body')
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const frames: SseFrame[] = []
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index = buffer.indexOf('\n\n')
      while (index >= 0) {
        const block = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        const frame = parseFrame(block)
        if (frame !== undefined) {
          frames.push(frame)
          await onEvent?.(frame)
        }
        index = buffer.indexOf('\n\n')
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  return frames
}

/**
 * 第一次调用返回 `run_command` 工具调用，第二次调用返回文本。
 * @param command - 要执行的命令。
 * @returns provider 工厂。
 */
function toolThenText(command: string): ProviderFactory {
  let calls = 0
  return () => ({
    async *stream() {
      calls += 1
      if (calls === 1) {
        yield { type: 'tool-call', callId: 'call-1', name: 'run_command', arguments: JSON.stringify({ command }) }
        yield { type: 'done', finishReason: 'tool-calls' }
        return
      }
      yield { type: 'text-delta', text: '工具完成' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
}

test('1) 真实 HTTP：tool 与 tool-result 由 run_command 触发', async () => {
  const { cwd, home } = await tempDirs()
  const host = await startWebHost({ port: 0, cwd, home, yes: true, llmFactory: withJudgeStub(toolThenText('echo approved')) })
  try {
    const response = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': host.sessionId },
      body: JSON.stringify({ message: '跑一下命令' }),
    })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/)
    const frames = await readChat(response)
    const names = frames.map((frame) => frame.event)
    assert.ok(names.includes('tool'), names.join(','))
    assert.ok(names.includes('tool-result'), names.join(','))

    const tool = frames.find((frame) => frame.event === 'tool')
    assert.equal(tool?.data.name, 'run_command')
    assert.equal(tool?.data.callId, 'call-1')
    assert.match(String(tool?.data.arguments), /approved/)

    const result = frames.find((frame) => frame.event === 'tool-result')
    assert.equal(result?.data.callId, 'call-1')
    assert.equal(result?.data.isError, false)
    assert.match(String(result?.data.content), /approved/)
    assert.equal(names.at(-1), 'done')
  } finally {
    await host.close()
  }
})

test('2) 真实 HTTP：approval 事件 + POST /api/approval 真实批准后工具执行', async () => {
  const { cwd, home } = await tempDirs()
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(toolThenText('echo approved-by-user')) })
  try {
    const response = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': host.sessionId },
      body: JSON.stringify({ message: '需要批准的命令' }),
    })
    assert.equal(response.status, 200)
    let approvedId: string | undefined
    const frames = await readChat(response, async (frame) => {
      if (frame.event !== 'approval') return
      approvedId = String(frame.data.id ?? '')
      assert.match(String(frame.data.command), /approved-by-user/)
      const resolved = await fetch(`${host.url}/api/approval`, {
        method: 'POST',
        // 与前端 harness-runtime 的请求一致：JSON + 当前会话 id。
        headers: { 'content-type': 'application/json', 'x-session-id': host.sessionId },
        body: JSON.stringify({ id: approvedId, allow: true }),
      })
      const body = await resolved.json() as { resolved?: boolean; error?: string }
      assert.equal(resolved.status, 200, JSON.stringify(body))
      assert.equal(body.resolved, true, JSON.stringify({ frame: frame.data, response: body, sessionId: host.sessionId }))
    })
    assert.ok(approvedId !== undefined, '没有收到 approval 事件')
    const names = frames.map((frame) => frame.event)
    assert.ok(names.includes('approval'), names.join(','))
    assert.ok(names.includes('tool-result'), names.join(','))

    const result = frames.find((frame) => frame.event === 'tool-result')
    assert.equal(result?.data.isError, false)
    assert.match(String(result?.data.content), /approved-by-user/)
    assert.equal(names.at(-1), 'done')
  } finally {
    await host.close()
  }
})

test('3) 真实 HTTP：拒绝命令后工具结果是 isError，且副作用没有发生', async () => {
  const { cwd, home } = await tempDirs()
  const marker = join(cwd, 'marker')
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(toolThenText('echo x > marker')) })
  try {
    const response = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': host.sessionId },
      body: JSON.stringify({ message: '拒绝这条命令' }),
    })
    assert.equal(response.status, 200)
    let deniedId: string | undefined
    const frames = await readChat(response, async (frame) => {
      if (frame.event !== 'approval') return
      deniedId = String(frame.data.id ?? '')
      assert.match(String(frame.data.command), /marker/)
      const resolved = await fetch(`${host.url}/api/approval`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-session-id': host.sessionId },
        body: JSON.stringify({ id: deniedId, allow: false }),
      })
      const body = await resolved.json() as { resolved?: boolean; error?: string }
      assert.equal(resolved.status, 200, JSON.stringify(body))
      assert.equal(body.resolved, true, JSON.stringify({ frame: frame.data, response: body, sessionId: host.sessionId }))
    })
    assert.ok(deniedId !== undefined, '没有收到 approval 事件')
    const names = frames.map((frame) => frame.event)
    assert.ok(names.includes('approval'), names.join(','))
    assert.ok(names.includes('tool-result'), names.join(','))

    const result = frames.find((frame) => frame.event === 'tool-result')
    assert.equal(result?.data.isError, true)
    assert.match(String(result?.data.content), /command rejected/)
    // 拒绝必须发生在执行前：命令重定向出来的文件不存在。
    await assert.rejects(access(marker), (error: unknown) => {
      assert.equal((error as NodeJS.ErrnoException).code, 'ENOENT')
      return true
    })
    // 工具被拒绝是正常轮次结束，不是 error。
    assert.equal(names.includes('error'), false, names.join(','))
    assert.equal(names.at(-1), 'done')
  } finally {
    await host.close()
  }
})

test('4) 真实 HTTP：provider 失败走 SSE error，不改成 4xx/5xx', async () => {
  const { cwd, home } = await tempDirs()
  const failing: ProviderFactory = () => ({
    async *stream() {
      yield { type: 'text-delta', text: '开始' }
      throw new Error('provider boom')
    },
  })
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(failing) })
  try {
    const response = await fetch(`${host.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': host.sessionId },
      body: JSON.stringify({ message: '触发失败' }),
    })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/)
    const frames = await readChat(response)
    const errors = frames.filter((frame) => frame.event === 'error')
    assert.ok(errors.length >= 1, frames.map((frame) => frame.event).join(','))
    assert.match(String(errors[0]?.data.message), /provider boom|failed/i)
  } finally {
    await host.close()
  }
})
