/**
 * 计划（v1）的契约测试：真实 web host + 脚本 provider + 真实 stdio 会话文件。
 *
 * 覆盖：`POST /api/session/plan` 切换与报告、计划策略段只在下一次请求生效、
 * 工具目录不随计划变化、`exit_plan` 的批准/拒绝两条路径、resume 与 fork
 * 保留状态，以及没有评审通道时失败关闭。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '@new-harness/base'
import { forkSession, readSessionMeta } from '@new-harness/session-persistence-jsonl'
import type { ProviderFactory } from '@new-harness/llm'
import { startWebHost } from '../src/server.ts'
import { makeDistFixture } from './dist-fixture.ts'
import { withJudgeStub } from './judge-stub.ts'

// 测试不构建 studio 壳：用夹具产物让 host 有页面可服务。
process.env.HARNESS_DIST = await makeDistFixture()

/** 计划原文：模型通过 exit_plan 交出的东西。 */
const PLAN_TEXT = '# Plan\n\n1. Read the code.\n2. Change the code.'

/** 一条 SSE 帧。 */
interface SseFrame {
  /** 事件名。 */
  readonly event: string
  /** 已解析的 JSON 数据。 */
  readonly data: Record<string, unknown>
}

/** 一次运行里记录的 provider 调用。 */
interface ProviderCalls {
  /** 每次调用看到的 system 文本（第一条 system 消息）。 */
  readonly systems: string[]
  /** 工厂。 */
  readonly factory: ProviderFactory
}

/**
 * 第一次调用请求 `exit_plan`，之后回一段文本；记录每次请求的 system。
 * @returns 工厂与 system 记录。
 */
function planToolProvider(): ProviderCalls {
  const systems: string[] = []
  let calls = 0
  const factory: ProviderFactory = () => ({
    async *stream(request) {
      const system = request.messages.find((message) => message.role === 'system')
      systems.push(typeof system?.content === 'string' ? system.content : '')
      calls += 1
      if (calls === 1) {
        yield {
          type: 'tool-call',
          callId: 'call-plan',
          name: 'exit_plan',
          arguments: JSON.stringify({ plan: PLAN_TEXT }),
        }
        yield { type: 'done', finishReason: 'tool-calls' }
        return
      }
      yield { type: 'text-delta', text: 'reply' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  return { systems, factory }
}

/**
 * 只回文本的 provider：用于不需要触发计划评审的轮次。
 * @param systems - 每次调用看到的 system 文本会追加到这里。
 * @returns 工厂。
 */
function textProvider(systems: string[] = []): ProviderFactory {
  return () => ({
    async *stream(request) {
      const system = request.messages.find((message) => message.role === 'system')
      systems.push(typeof system?.content === 'string' ? system.content : '')
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
}

/**
 * 建一个临时 cwd 与 home。
 * @returns 两个目录的绝对路径。
 */
async function makeDirs(): Promise<{ cwd: string; home: string }> {
  return {
    cwd: await mkdtemp(join(tmpdir(), 'harness-plan-web-cwd-')),
    home: await mkdtemp(join(tmpdir(), 'harness-plan-web-home-')),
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
 * 读完一条 chat SSE；计划评审帧交给回调处理。
 * @param response - `/api/chat` 的响应。
 * @param onApproval - 收到 `approval` 帧时调用。
 * @returns 收到的全部帧。
 */
async function readChat(
  response: Response,
  onApproval?: (frame: SseFrame) => void,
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
          if (frame.event === 'approval') onApproval?.(frame)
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
 * 发一条消息并读完 SSE。
 * @param url - host 根地址。
 * @param sessionId - 目标会话 id。
 * @param message - 用户消息。
 * @param onApproval - 收到审批/评审帧时调用。
 * @returns 收到的全部帧。
 */
async function chat(
  url: string,
  sessionId: string,
  message: string,
  onApproval?: (frame: SseFrame) => void,
): Promise<SseFrame[]> {
  const response = await fetch(`${url}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': sessionId },
    body: JSON.stringify({ message }),
  })
  assert.equal(response.status, 200)
  return await readChat(response, onApproval)
}

/**
 * 回应一次审批/评审。
 * @param url - host 根地址。
 * @param sessionId - 目标会话 id。
 * @param id - 提示 id。
 * @param allow - 是否批准。
 * @returns 响应状态。
 */
async function respond(url: string, sessionId: string, id: string, allow: boolean): Promise<number> {
  const response = await fetch(`${url}/api/approval`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': sessionId },
    body: JSON.stringify({ id, allow }),
  })
  return response.status
}

/**
 * 切换计划。
 * @param url - host 根地址。
 * @param sessionId - 目标会话 id。
 * @param active - 是否激活。
 * @returns 响应。
 */
async function setPlan(url: string, sessionId: string, active: boolean): Promise<Response> {
  return await fetch(`${url}/api/session/plan`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': sessionId },
    body: JSON.stringify({ active }),
  })
}

/**
 * 从 `/api/history` 取每步请求头里的工具名。
 * @param url - host 根地址。
 * @returns 每一步的工具名数组。
 */
async function headerTools(url: string): Promise<string[][]> {
  const body = await (await fetch(`${url}/api/history`)).json() as {
    turns: Array<{ events: Array<{ type: string; data: Record<string, unknown> }> }>
  }
  const tools: string[][] = []
  for (const turn of body.turns) {
    for (const event of turn.events) {
      if (event.type !== 'request/header') continue
      const list = Array.isArray(event.data.tools) ? event.data.tools : []
      tools.push(list.filter((name): name is string => typeof name === 'string'))
    }
  }
  return tools
}

test('1) 开启计划：下一轮 system 含策略段、工具目录不变；批准退出并对下一请求生效', async () => {
  const { cwd, home } = await makeDirs()
  const provider = planToolProvider()
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(provider.factory) })
  try {
    const enabled = await setPlan(host.url, host.sessionId, true)
    assert.equal(enabled.status, 200)
    assert.deepEqual(await enabled.json(), { sessionId: host.sessionId, plan: true })

    const session = await (await fetch(`${host.url}/api/session`)).json() as { plan?: boolean }
    assert.equal(session.plan, true)
    const sessions = await (await fetch(`${host.url}/api/sessions`)).json() as {
      sessions: Array<{ id: string; plan?: boolean }>
    }
    assert.equal(sessions.sessions.find((entry) => entry.id === host.sessionId)?.plan, true)

    // 批准路径：SSE 里出现 plan 评审帧，回应 allow=true。
    let approvalId: string | undefined
    const frames = await chat(host.url, host.sessionId, '先给个计划', (frame) => {
      if (frame.data.kind !== 'plan') return
      approvalId = String(frame.data.id)
      assert.equal(frame.data.plan, PLAN_TEXT)
      assert.equal(frame.data.sessionId, host.sessionId)
      void respond(host.url, host.sessionId, approvalId, true)
    })
    assert.ok(approvalId !== undefined, `没有收到计划评审帧：${frames.map((frame) => frame.event).join(',')}`)
    assert.equal(frames.at(-1)?.event, 'done')

    // 第一段请求在计划内（策略段在），批准后同一轮的下一个请求已经退出计划。
    assert.match(provider.systems[0] ?? '', /Planning is active/)
    assert.equal((provider.systems[1] ?? '').includes('Planning is active'), false)

    // 会话头已经退出计划。
    assert.equal((await (await fetch(`${host.url}/api/session`)).json() as { plan?: boolean }).plan, false)

    // 工具目录不含计划开关：两步的 request/header 都有同一个 exit_plan。
    const steps = await headerTools(host.url)
    assert.equal(steps.length, 2)
    assert.ok(steps[0]?.includes('exit_plan'), steps[0]?.join(','))
    assert.deepEqual(steps[0], steps[1])
  } finally {
    await host.close()
  }
})

test('2) 拒绝计划：工具结果是失败、计划保持，下一个请求仍带策略段', async () => {
  const { cwd, home } = await makeDirs()
  const provider = planToolProvider()
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(provider.factory) })
  try {
    assert.equal((await setPlan(host.url, host.sessionId, true)).status, 200)
    let approvalId: string | undefined
    const frames = await chat(host.url, host.sessionId, '给个计划', (frame) => {
      if (frame.data.kind !== 'plan') return
      approvalId = String(frame.data.id)
      void respond(host.url, host.sessionId, approvalId, false)
    })
    assert.ok(approvalId !== undefined)
    assert.equal(frames.at(-1)?.event, 'done')

    // 拒绝不退出计划，第二个请求仍然带计划策略。
    assert.match(provider.systems[1] ?? '', /Planning is active/)
    assert.equal((await (await fetch(`${host.url}/api/session`)).json() as { plan?: boolean }).plan, true)

    // record 里能看到失败的工具结果。
    const history = await (await fetch(`${host.url}/api/history`)).text()
    assert.match(history, /exit_plan/)
    assert.match(history, /plan not approved/)
  } finally {
    await host.close()
  }
})

test('3) /plan off 之后下一轮不再注入策略段', async () => {
  const { cwd, home } = await makeDirs()
  const systems: string[] = []
  const factory: ProviderFactory = () => ({
    async *stream(request) {
      systems.push(typeof request.messages[0]?.content === 'string' ? request.messages[0].content : '')
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(factory) })
  try {
    assert.equal((await setPlan(host.url, host.sessionId, true)).status, 200)
    const off = await setPlan(host.url, host.sessionId, false)
    assert.equal(off.status, 200)
    assert.deepEqual(await off.json(), { sessionId: host.sessionId, plan: false })
    assert.equal((await (await fetch(`${host.url}/api/session`)).json() as { plan?: boolean }).plan, false)
    await chat(host.url, host.sessionId, '普通消息')
    assert.equal((systems[0] ?? '').includes('Planning is active'), false)
  } finally {
    await host.close()
  }
})

test('4) resume 与 fork 保留计划状态', async () => {
  const { cwd, home } = await makeDirs()
  const provider = planToolProvider()
  const first = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(provider.factory) })
  const sessionId = first.sessionId
  try {
    assert.equal((await setPlan(first.url, sessionId, true)).status, 200)
  } finally {
    await first.close()
  }

  // fork 会话头带 plan。
  const forked = await forkSession(home, sessionId)
  assert.equal((await readSessionMeta(home, forked)).plan, true)

  // 重开 host 并恢复会话：状态从会话头回来，下一轮仍注入策略段。
  const reopenedSystems: string[] = []
  const second = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(textProvider(reopenedSystems)) })
  try {
    const opened = await fetch(`${second.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    })
    assert.equal(opened.status, 200)
    const session = await (await fetch(`${second.url}/api/session`)).json() as { plan?: boolean }
    assert.equal(session.plan, true)
    await chat(second.url, sessionId, '恢复后继续')
    assert.match(reopenedSystems[0] ?? '', /Planning is active/)
  } finally {
    await second.close()
  }
})

test('5) 非法请求与无评审通道时的失败关闭', async () => {
  const { cwd, home } = await makeDirs()
  const provider = planToolProvider()
  const host = await startWebHost({ port: 0, cwd, home, llmFactory: withJudgeStub(provider.factory) })
  try {
    const bad = await fetch(`${host.url}/api/session/plan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': host.sessionId },
      body: JSON.stringify({ active: 'yes' }),
    })
    assert.equal(bad.status, 400)
    const unknown = await setPlan(host.url, 'missing-session', true)
    assert.equal(unknown.status, 404)
  } finally {
    await host.close()
  }

  // 没有 reviewPlan 的 harness：exit_plan 失败关闭，计划保持。
  const bare = await createHarness({
    cwd: (await makeDirs()).cwd,
    home: (await makeDirs()).home,
    llmFactory: withJudgeStub(provider.factory),
  })
  try {
    assert.equal(await bare.setPlanning(true), true)
    const execution = await bare.ctx.tools.execute([
      {
        callId: 'c1',
        name: 'exit_plan',
        arguments: JSON.stringify({ plan: PLAN_TEXT }),
      },
    ])
    assert.equal(execution.results[0]?.isError, true)
    assert.match(execution.results[0]?.content ?? '', /no plan review channel/)
    assert.equal(bare.planning, true)
  } finally {
    await bare.dispose()
  }
})

test('6) 拒绝带反馈时，工具结果与模型下一步都能看到反馈；无反馈时明确未批准', async () => {
  // 第二次请求里，把所有 tool 消息的文本收下来：这就是模型下一步看到的反馈。
  const toolMessagesOf = (): { factory: ProviderFactory; toolMessages: string[] } => {
    const toolMessages: string[] = []
    let calls = 0
    const factory: ProviderFactory = () => ({
      async *stream(request) {
        calls += 1
        if (calls === 1) {
          yield {
            type: 'tool-call',
            callId: 'call-plan',
            name: 'exit_plan',
            arguments: JSON.stringify({ plan: PLAN_TEXT }),
          }
          yield { type: 'done', finishReason: 'tool-calls' }
          return
        }
        for (const message of request.messages) {
          if (message.role !== 'tool') continue
          toolMessages.push(typeof message.content === 'string' ? message.content : JSON.stringify(message.content))
        }
        yield { type: 'text-delta', text: 'reply' }
        yield { type: 'done', finishReason: 'stop' }
      },
    })
    return { factory, toolMessages }
  }

  const dirs = await makeDirs()
  const withFeedback = toolMessagesOf()
  const harness = await createHarness({
    cwd: dirs.cwd,
    home: dirs.home,
    llmFactory: withJudgeStub(withFeedback.factory),
    reviewPlan: async () => ({ approved: false, feedback: '把第 2 步拆成两步' }),
  })
  try {
    assert.equal(await harness.setPlanning(true), true)
    harness.agent.send({ content: '给个计划' })
    await harness.agent.whenIdle()
    assert.equal(withFeedback.toolMessages.length >= 1, true)
    assert.match(withFeedback.toolMessages[0] ?? '', /plan not approved: 把第 2 步拆成两步/)
    assert.equal(harness.planning, true, '拒绝后计划保持')
  } finally {
    await harness.dispose()
  }

  const plainDirs = await makeDirs()
  const plain = toolMessagesOf()
  const plainHarness = await createHarness({
    cwd: plainDirs.cwd,
    home: plainDirs.home,
    llmFactory: withJudgeStub(plain.factory),
    reviewPlan: async () => ({ approved: false }),
  })
  try {
    assert.equal(await plainHarness.setPlanning(true), true)
    plainHarness.agent.send({ content: '给个计划' })
    await plainHarness.agent.whenIdle()
    // 没有反馈也要明确「未批准」，不能给一个空成功结果。
    assert.match(plain.toolMessages[0] ?? '', /plan not approved by the user/)
  } finally {
    await plainHarness.dispose()
  }
})
