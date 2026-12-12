/**
 * loop 的模式运行契约测试：single / tool-loop / sequence 的执行，能力缺失
 * fail-closed，single 不声明工具面也不执行工具。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import RecordStore from '@new-harness/record'
import LlmRegistry from '@new-harness/llm'
import ContextRegistry from '@new-harness/context'
import ToolRegistry from '@new-harness/tools'
import { CHAT_MODE, normalizeMode } from '@new-harness/mode'
import type { AgentMode } from '@new-harness/mode'
import type { ChatRequest, StreamEvent } from '@new-harness/llm'
import type { RecordId } from '@new-harness/record'
import AgentLoop from '../src/index.ts'
import type { LoopBinding } from '../src/index.ts'

/** 脚本里的一步：正常结束的一段文本，或一次工具调用。 */
type Script = StreamEvent[]

/** 模型路由：provider 身份由脚本化 provider 忽略。 */
const ROUTE = { provider: 'stub', model: 'stub-1' } as const

/**
 * 「一段文本 + 正常结束」。
 * @param text - 正文。
 * @returns 事件脚本。
 */
function say(text: string): Script {
  return [{ type: 'text-delta', text }, { type: 'done', finishReason: 'stop' }]
}

/**
 * 「请求一次工具 + 正常结束」。
 * @param name - 工具名。
 * @param args - 入参 JSON。
 * @returns 事件脚本。
 */
function callTool(name: string, args: unknown): Script {
  return [
    { type: 'tool-call', callId: 'call-1', name, arguments: JSON.stringify(args) },
    { type: 'done', finishReason: 'tool-calls' },
  ]
}

/** 一个装好 agent/record/llm/context/tools/loop 的应用。 */
interface Booted {
  /** 承载服务的 context。 */
  readonly ctx: Context
  /** 绑定的 record id。 */
  readonly recordId: RecordId
  /** 每次模型调用收到的请求。 */
  readonly requests: ChatRequest[]
  /** 工具执行次数。 */
  readonly toolCalls: { count: number }
}

/**
 * 启动一个带脚本化 provider 与 echo 工具的应用。
 * @param scripts - 每次模型调用依次取用的事件脚本。
 * @returns 应用观察面。
 */
async function boot(scripts: readonly Script[]): Promise<Booted> {
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  await ctx.use(RecordStore)
  await ctx.use(LlmRegistry)
  await ctx.use(ContextRegistry)
  await ctx.use(ToolRegistry)
  const queue = [...scripts]
  const requests: ChatRequest[] = []
  ctx.llm.register(ROUTE.provider, () => ({
    async *stream(request: ChatRequest): AsyncGenerator<StreamEvent> {
      requests.push(request)
      for (const event of queue.shift() ?? []) yield event
    },
  }))
  const toolCalls = { count: 0 }
  ctx.tools.declare({
    name: 'echo',
    description: 'echo the input text',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
    execute: (input) => {
      toolCalls.count += 1
      return { content: `echo:${(input as { text: string }).text}` }
    },
  })
  await ctx.use(AgentLoop)
  const record = ctx.records.create({ kind: 'memory' })
  return { ctx, recordId: record.id, requests, toolCalls }
}

/**
 * 造一个绑定。
 * @param app - 已启动的应用。
 * @param mode - 模式。
 * @returns loop 绑定。
 */
function binding(app: Booted, mode: AgentMode): LoopBinding {
  return {
    record: app.recordId,
    route: { provider: ROUTE.provider, model: ROUTE.model },
    mode,
  }
}

/**
 * 读 record 事件类型与失败终态。
 * @param app - 已启动的应用。
 * @returns 事件列表。
 */
function events(app: Booted) {
  return app.ctx.records.get(app.recordId)!.events()
}

test('1) chat：单次推理不声明工具面，一轮一个 step 收尾', async () => {
  const app = await boot([say('hello')])
  const handle = await app.ctx.agents.create({ driver: binding(app, CHAT_MODE) })
  handle.send({ content: 'hi' })
  await handle.whenIdle()

  assert.equal(app.requests.length, 1)
  assert.equal(app.requests[0]?.tools, undefined)
  assert.deepEqual(
    events(app).filter((event) => event.type === 'turn/end').map((event) => event.data),
    [{ steps: 1, outcome: 'completed' }],
  )
  assert.deepEqual(app.ctx.records.get(app.recordId)!.deriveMessages(), [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
  ])
  await handle.dispose()
})

test('2) single 组织不允许工具调用：不执行、不写无法配对的历史', async () => {
  const app = await boot([callTool('echo', { text: 'x' })])
  const handle = await app.ctx.agents.create({ driver: binding(app, CHAT_MODE) })
  handle.send({ content: 'use a tool' })
  await assert.rejects(handle.whenIdle(), /single does not allow tool calls/)
  assert.equal(app.toolCalls.count, 0)
  assert.equal(
    events(app).some((event) => event.type === 'assistant/message' || event.type === 'tool/result'),
    false,
  )
  const end = events(app).find((event) => event.type === 'step/end')
  assert.equal((end?.data as { outcome?: string })?.outcome, 'failed')
  assert.equal(handle.agent.phase, 'idle')
  await handle.dispose()
})

test('3) tool-loop 没有 tools 能力时失败关闭', async () => {
  const mode = normalizeMode({
    id: 'loop-no-tools',
    capabilities: { model: { required: true } },
    organization: 'tool-loop',
  })
  const app = await boot([say('never')])
  const handle = await app.ctx.agents.create({ driver: binding(app, mode) })
  handle.send({ content: 'hi' })
  await assert.rejects(handle.whenIdle(), /requires the "tools" capability/)
  assert.equal(app.requests.length, 0)
  await handle.dispose()
})

test('4) 必需能力在运行时缺席时失败关闭（附件）', async () => {
  const mode = normalizeMode({
    id: 'needs-attachments',
    capabilities: { model: { required: true }, attachments: { required: true } },
    organization: 'single',
  })
  const app = await boot([say('never')])
  const handle = await app.ctx.agents.create({ driver: binding(app, mode) })
  handle.send({ content: 'hi' })
  await assert.rejects(handle.whenIdle(), /requires the "attachments" capability/)
  assert.equal(app.requests.length, 0)
  await handle.dispose()
})

test('5) sequence：先走一次不带工具的推理，再进入工具循环执行', async () => {
  const app = await boot([
    say('THINK: echo x'),
    callTool('echo', { text: 'x' }),
    say('DONE'),
  ])
  const sequence = normalizeMode({
    id: 'staged',
    capabilities: { model: { required: true }, tools: { required: false } },
    organization: {
      kind: 'sequence',
      phases: [
        { id: 'think', organization: { kind: 'single' } },
        { id: 'work', organization: { kind: 'tool-loop' } },
      ],
    },
    prompt: 'Walk the phases in order.',
  })
  const handle = await app.ctx.agents.create({ driver: binding(app, sequence) })
  handle.send({ content: 'do it' })
  await handle.whenIdle()

  assert.equal(app.requests.length, 3)
  // 第一阶段没有工具面；工具循环阶段才有。
  assert.equal(app.requests[0]?.tools, undefined)
  assert.deepEqual(app.requests[1]?.tools?.map((tool) => tool.name), ['echo'])
  assert.equal(app.toolCalls.count, 1)
  assert.deepEqual(
    events(app).filter((event) => event.type === 'turn/end').map((event) => event.data),
    [{ steps: 3, outcome: 'completed' }],
  )
  const messages = app.ctx.records.get(app.recordId)!.deriveMessages()
  assert.deepEqual(messages.map((message) => message.role), ['user', 'assistant', 'assistant', 'tool', 'assistant'])
  assert.equal((messages[3] as { content: string }).content, 'echo:x')
  await handle.dispose()
})
