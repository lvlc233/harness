/**
 * action 与 loop 的接线契约：正文里的块被剥掉、事件写进 record、chat（单次推理）
 * 也能用，模型可见历史里没有协议；目录进 system。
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
import { mountAction } from '@new-harness/action'
import type { ActionDescriptor, ActionHost } from '@new-harness/action'
import type { ChatRequest, StreamEvent } from '@new-harness/llm'
import type { RecordId } from '@new-harness/record'
import AgentLoop from '../src/index.ts'
import type { LoopBinding } from '../src/index.ts'

/** 模型路由：provider 身份由脚本化 provider 忽略。 */
const ROUTE = { provider: 'stub', model: 'stub-1' } as const

/** 一条模型可发起的只读动作。 */
const SEARCH: ActionDescriptor = {
  id: 'harness.notes.search',
  title: '搜索笔记',
  description: '在已经记下的笔记里搜索一段文字',
  input: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  examples: ['找我关于设计稿的笔记'],
  authority: ['user', 'model'],
  confirmation: 'none',
}

/** 一次运行要观察的面。 */
interface Booted {
  readonly ctx: Context
  readonly recordId: RecordId
  readonly requests: ChatRequest[]
}

/**
 * 启动一个挂了 action 的 chat 应用。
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
  const host: ActionHost = {
    actions: () => [SEARCH],
    validateArgs: () => undefined,
    execute: async () => ({ receipt: '找到 1 条笔记', result: { notes: ['设计稿'] } }),
  }
  mountAction(ctx, { host })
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

test('1) chat 里也能发起动作：块从正文剥掉、写 action/result、不进模型历史', async () => {
  const app = await boot([
    {
      type: 'text-delta',
      text: '我去找一下。<action>{"action":"harness.notes.search","args":{"query":"设计稿"}}</action>',
    },
    { type: 'done', finishReason: 'stop' },
  ])
  const handle = await app.ctx.agents.create({ driver: binding(app) })
  handle.send({ content: '找一下笔记里关于设计稿的内容' })
  await handle.whenIdle()

  // 目录（含协议）进系统提示词；chat 没有工具面也能拿到。
  const system = app.requests[0]?.messages[0]
  assert.equal(system?.role, 'system')
  const systemText = system !== undefined && 'content' in system ? String(system.content) : ''
  assert.match(systemText, /## 能力动作（action）/)
  assert.match(systemText, /harness\.notes\.search「搜索笔记」/)

  const record = app.ctx.records.get(app.recordId)!
  const assistant = record.events().find((event) => event.type === 'assistant/message')
  assert.equal((assistant?.data as { content: string }).content, '我去找一下。')
  const results = record.events().filter((event) => event.type === 'action/result')
  assert.equal(results.length, 1)
  const data = results[0]!.data as { action: string; title: string; receipt: string }
  assert.equal(data.action, 'harness.notes.search')
  assert.equal(data.title, '搜索笔记')
  assert.equal(data.receipt, '找到 1 条笔记')
  // 动作不投影进模型可见历史：历史里只有剥掉块之后的那句话。
  assert.deepEqual(record.deriveMessages(), [
    { role: 'user', content: '找一下笔记里关于设计稿的内容' },
    { role: 'assistant', content: '我去找一下。' },
  ])
  await handle.dispose()
})

test('2) 动作失败（不存在）写 action/failed，这一轮照常完成', async () => {
  const app = await boot([
    {
      type: 'text-delta',
      text: '<action>{"action":"harness.notes.nope","args":{}}</action>',
    },
    { type: 'done', finishReason: 'stop' },
  ])
  const handle = await app.ctx.agents.create({ driver: binding(app) })
  handle.send({ content: '试试' })
  await handle.whenIdle()
  const record = app.ctx.records.get(app.recordId)!
  const failed = record.events().filter((event) => event.type === 'action/failed')
  assert.equal(failed.length, 1)
  assert.match((failed[0]!.data as { error: string }).error, /没有「harness\.notes\.nope」这个动作/)
  assert.equal(record.events().some((event) => event.type === 'action/result'), false)
  await handle.dispose()
})

test('3) 没挂 action 时正文原样保留，不解析协议', async () => {
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  await ctx.use(RecordStore)
  await ctx.use(LlmRegistry)
  await ctx.use(ContextRegistry)
  await ctx.use(ToolRegistry)
  const text = '前缀 <action>{"action":"x","args":{}}</action> 后缀'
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
  assert.equal(record.events().some((event) => event.type.startsWith('action/')), false)
  await handle.dispose()
})
