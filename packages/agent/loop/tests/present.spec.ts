/**
 * present 与 loop 的接线契约：正文里的块被剥掉、事件写进 record、chat（单次推理）
 * 也能用，模型可见历史里没有协议。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import RecordStore from '@new-harness/record'
import LlmRegistry from '@new-harness/llm'
import ContextRegistry from '@new-harness/context'
import ToolRegistry from '@new-harness/tools'
import { CHAT_MODE } from '@new-harness/mode'
import { mountPresent } from '@new-harness/present'
import type { ChatRequest, StreamEvent } from '@new-harness/llm'
import type { RecordId } from '@new-harness/record'
import AgentLoop from '../src/index.ts'
import type { LoopBinding } from '../src/index.ts'

/** 模型路由：provider 身份由脚本化 provider 忽略。 */
const ROUTE = { provider: 'stub', model: 'stub-1' } as const

/** 一次运行要观察的面。 */
interface Booted {
  readonly ctx: Context
  readonly recordId: RecordId
  readonly requests: ChatRequest[]
}

/**
 * 启动一个挂了 present 的应用。
 * @param script - 一次模型调用的事件脚本。
 * @returns 运行观察面。
 */
async function boot(script: readonly StreamEvent[]): Promise<Booted> {
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  await ctx.use(RecordStore)
  await ctx.use(LlmRegistry)
  await ctx.use(ContextRegistry)
  await ctx.use(ToolRegistry)
  mountPresent(ctx, { cwd: process.cwd() })
  const requests: ChatRequest[] = []
  ctx.llm.register(ROUTE.provider, () => ({
    async *stream(request: ChatRequest): AsyncGenerator<StreamEvent> {
      requests.push(request)
      for (const event of script) yield event
    },
  }))
  await ctx.use(AgentLoop)
  const record = ctx.records.create({ kind: 'memory' })
  return { ctx, recordId: record.id, requests }
}

/**
 * 造一个 chat（single）绑定。
 * @param app - 已启动的应用。
 * @returns loop 绑定。
 */
function binding(app: Booted): LoopBinding {
  return {
    record: app.recordId,
    route: { provider: ROUTE.provider, model: ROUTE.model },
    mode: CHAT_MODE,
  }
}

test('1) chat 里也能 present：块从正文剥掉、写 present/action、不进模型历史', async () => {
  const app = await boot([
    {
      type: 'text-delta',
      text: '用量在上面。<present>{"form":"focused","by":"user","reason":"你要看用量","blocks":[{"state":"usage","params":{}}]}</present>',
    },
    { type: 'done', finishReason: 'stop' },
  ])
  const handle = await app.ctx.agents.create({ driver: binding(app) })
  handle.send({ content: '看下用量' })
  await handle.whenIdle()

  // 目录（含协议）进系统提示词；chat 没有工具面也能拿到。
  const system = app.requests[0]?.messages[0]
  assert.equal(system?.role, 'system')
  const systemText = system !== undefined && 'content' in system ? String(system.content) : ''
  assert.match(systemText, /状态上屏（present）/)
  assert.match(systemText, /usage「用量」/)

  const record = app.ctx.records.get(app.recordId)!
  const assistant = record.events().find((event) => event.type === 'assistant/message')
  assert.equal((assistant?.data as { content: string }).content, '用量在上面。')
  const presented = record.events().filter((event) => event.type === 'present/action')
  assert.equal(presented.length, 1)
  const data = presented[0]!.data as {
    by: string
    form: string
    blocks: readonly { state: string; lifetime: string }[]
  }
  assert.equal(data.by, 'user')
  assert.equal(data.form, 'focused')
  assert.equal(data.blocks[0]?.state, 'usage')
  // present 不投影进模型可见历史：历史里只有剥掉块之后的那句话。
  assert.deepEqual(record.deriveMessages(), [
    { role: 'user', content: '看下用量' },
    { role: 'assistant', content: '用量在上面。' },
  ])
  await handle.dispose()
})

test('2) 状态不存在：写 present/failed，这一轮照常完成', async () => {
  const app = await boot([
    {
      type: 'text-delta',
      text: '<present>{"form":"inline","by":"agent","reason":"x","blocks":[{"state":"frobnicate","params":{}}]}</present>',
    },
    { type: 'done', finishReason: 'stop' },
  ])
  const handle = await app.ctx.agents.create({ driver: binding(app) })
  handle.send({ content: 'hi' })
  await handle.whenIdle()
  const record = app.ctx.records.get(app.recordId)!
  const failed = record.events().filter((event) => event.type === 'present/failed')
  assert.equal(failed.length, 1)
  assert.match((failed[0]!.data as { error: string }).error, /没有「frobnicate」这个状态/)
  assert.equal(record.events().some((event) => event.type === 'present/action'), false)
  await handle.dispose()
})

test('3) 没挂 present 时正文原样保留，不解析协议', async () => {
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  await ctx.use(RecordStore)
  await ctx.use(LlmRegistry)
  await ctx.use(ContextRegistry)
  await ctx.use(ToolRegistry)
  const text = '前缀 <present>{"form":"inline"}</present> 后缀'
  ctx.llm.register(ROUTE.provider, () => ({
    async *stream(): AsyncGenerator<StreamEvent> {
      yield { type: 'text-delta', text }
      yield { type: 'done', finishReason: 'stop' }
    },
  }))
  await ctx.use(AgentLoop)
  const record = ctx.records.create({ kind: 'memory' })
  const handle = await ctx.agents.create({
    driver: { record: record.id, route: { provider: ROUTE.provider, model: ROUTE.model }, mode: CHAT_MODE },
  })
  handle.send({ content: 'hi' })
  await handle.whenIdle()
  const assistant = record.events().find((event) => event.type === 'assistant/message')
  assert.equal((assistant?.data as { content: string }).content, text)
  assert.equal(record.events().some((event) => event.type.startsWith('present/')), false)
  await handle.dispose()
})
