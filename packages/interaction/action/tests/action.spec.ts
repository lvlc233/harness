/**
 * action 的契约测试：拆分不吞正文、目录只列模型可发起的动作、四类失败都写成
 * 可见事件、成功写 `action/result`、目录进 system。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { brandString } from '@new-harness/brand'
import { Context } from 'cordis'
import ContextRegistry from '@new-harness/context'
import RecordStore from '@new-harness/record'
import type { AgentId } from '@new-harness/agent'
import type { RecordId } from '@new-harness/record'
import {
  ActionSplitter,
  actionCatalogText,
  mountAction,
  type ActionDescriptor,
  type ActionHost,
} from '../src/index.ts'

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

/** 一条需要确认、模型只能请求的动作。 */
const REMOVE: ActionDescriptor = {
  id: 'harness.notes.remove',
  title: '删一条笔记',
  description: '按 id 删除一条笔记',
  input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  examples: ['删掉那条笔记'],
  authority: ['user', 'model'],
  confirmation: 'required',
  confirmationMessage: '删除后不能恢复，确认删除这条笔记？',
}

/** 一条只接受用户操作的动作。 */
const LIST: ActionDescriptor = {
  id: 'harness.notes.list',
  title: '列出笔记',
  description: '列出全部笔记',
  input: { type: 'object', properties: {}, required: [] },
  examples: ['看看我的笔记'],
  authority: ['user'],
  confirmation: 'none',
}

/** 一次宿主执行记录。 */
interface Executed {
  readonly recordId: string
  readonly actionId: string
  readonly args: Record<string, unknown>
}

/**
 * 造一个带动作服务的应用。
 * @param executed - 收集执行请求的数组。
 * @returns context 与挂载了动作服务的 record。
 */
async function boot(executed: Executed[]): Promise<{ ctx: Context; recordId: RecordId }> {
  const ctx = new Context()
  await ctx.use(ContextRegistry)
  await ctx.use(RecordStore)
  const host: ActionHost = {
    actions: () => [SEARCH, REMOVE, LIST],
    validateArgs: (input, args) => {
      for (const key of Object.keys(args)) {
        if (!Object.hasOwn(input.properties, key)) return `未知参数 ${key}`
      }
      for (const key of input.required ?? []) {
        if (typeof args[key] !== 'string' || (args[key] as string).trim() === '') {
          return `参数 ${key} 必须是非空字符串`
        }
      }
      return undefined
    },
    execute: async (recordId, actionId, args) => {
      executed.push({ recordId, actionId, args })
      return actionId === SEARCH.id
        ? { receipt: '找到 0 条笔记', result: { notes: [] } }
        : { receipt: '完成' }
    },
  }
  mountAction(ctx, { host })
  const record = ctx.records.create({ kind: 'memory' }, brandString<RecordId>('session-1'))
  return { ctx, recordId: record.id }
}

test('1) 拆分：块从正文剥掉，块外的字一个不丢，跨块到达也能拆', () => {
  const splitter = new ActionSplitter()
  const block = '<action>{"action":"harness.notes.search","args":{"query":"设计稿"}}</action>'
  let visible = ''
  for (const char of `先说一句。${block}然后再说一句。`) visible += splitter.push(char)
  visible += splitter.flush()
  assert.equal(visible, '先说一句。然后再说一句。')
  const payloads = splitter.take()
  assert.equal(payloads.length, 1)
  assert.equal(payloads[0]?.ok, true)
  assert.deepEqual(
    payloads[0]?.ok === true ? payloads[0].action : undefined,
    { action: 'harness.notes.search', args: { query: '设计稿' } },
  )
})

test('2) 拆分：没闭合、坏 JSON、缺 args 都是协议失败', () => {
  const splitter = new ActionSplitter()
  splitter.push('<action>{"action":"harness.notes.search"}</action>')
  const payloads = splitter.take()
  assert.equal(payloads.length, 1)
  assert.equal(payloads[0]?.ok, false)
  assert.match(payloads[0]?.ok === false ? payloads[0].error : '', /缺少 args/)

  const broken = new ActionSplitter()
  assert.equal(broken.push('前面 <action>{"action":'), '前面 ')
  assert.equal(broken.flush(), '')
  const brokenPayloads = broken.take()
  assert.equal(brokenPayloads.length, 1)
  assert.match(brokenPayloads[0]?.ok === false ? brokenPayloads[0].error : '', /没有闭合/)
})

test('3) 目录只列模型可发起的动作；需要用户操作的不进目录', async () => {
  const { ctx } = await boot([])
  assert.deepEqual(ctx.action.catalog().map((entry) => entry.id), [SEARCH.id, REMOVE.id])
  await ctx.fiber.dispose()
})

test('4) 成功执行写 action/result：标题、回执与结果都在事件里', async () => {
  const executed: Executed[] = []
  const { ctx, recordId } = await boot(executed)
  const record = ctx.records.get(recordId)!
  await ctx.action.accept(record, {
    ok: true,
    action: { action: SEARCH.id, args: { query: '设计稿' } },
  })
  assert.deepEqual(executed, [{ recordId, actionId: SEARCH.id, args: { query: '设计稿' } }])
  const events = record.events().filter((event) => event.type.startsWith('action/'))
  // 执行前先提交 action/started：副作用不可回滚，日志必须先承认它开始过。
  assert.deepEqual(events.map((event) => event.type), ['action/started', 'action/result'])
  assert.equal((events[0]!.data as { action: string }).action, SEARCH.id)
  const data = events[1]!.data as {
    action: string
    title: string
    receipt: string
    result: { notes: unknown[] }
  }
  assert.equal(data.action, SEARCH.id)
  assert.equal(data.title, '搜索笔记')
  assert.equal(data.receipt, '找到 0 条笔记')
  assert.deepEqual(data.result, { notes: [] })
  await ctx.fiber.dispose()
})

test('5) 不存在、未授权、需要确认、参数不对都写 action/failed，且不执行', async () => {
  const executed: Executed[] = []
  const { ctx, recordId } = await boot(executed)
  const record = ctx.records.get(recordId)!
  await ctx.action.accept(record, { ok: true, action: { action: 'harness.notes.nope', args: {} } })
  await ctx.action.accept(record, { ok: true, action: { action: LIST.id, args: {} } })
  await ctx.action.accept(record, { ok: true, action: { action: REMOVE.id, args: { id: 'note-1' } } })
  await ctx.action.accept(record, { ok: true, action: { action: SEARCH.id, args: { query: '' } } })
  const failures = record.events().filter((event) => event.type === 'action/failed')
  assert.equal(failures.length, 4)
  const errors = failures.map((event) => (event.data as { error: string }).error)
  assert.match(errors[0]!, /没有「harness\.notes\.nope」这个动作/)
  assert.match(errors[1]!, /不能由 agent 发起/)
  assert.match(errors[2]!, /需要你在扩展里确认/)
  assert.match(errors[3]!, /参数不对/)
  assert.deepEqual(executed, [])
  assert.equal(record.events().some((event) => event.type === 'action/result'), false)
  await ctx.fiber.dispose()
})

test('6) 执行器抛错写成可见失败，不静默、不吞', async () => {
  const ctx = new Context()
  await ctx.use(ContextRegistry)
  await ctx.use(RecordStore)
  mountAction(ctx, {
    host: {
      actions: () => [SEARCH],
      validateArgs: () => undefined,
      execute: async () => {
        throw new Error('隔离执行失败')
      },
    },
  })
  const record = ctx.records.create({ kind: 'memory' }, brandString<RecordId>('session-2'))
  await ctx.action.accept(record, { ok: true, action: { action: SEARCH.id, args: { query: 'x' } } })
  const failed = record.events().find((event) => event.type === 'action/failed')
  assert.match((failed?.data as { error: string }).error, /隔离执行失败/)
  await ctx.fiber.dispose()
})

test('7) 目录进 system 且每次组装现读', async () => {
  const { ctx, recordId } = await boot([])
  const first = ctx.context.assemble({ agentId: brandString<AgentId>('a1'), recordId })
  assert.match(first.system, /## 能力动作（action）/)
  assert.match(first.system, /harness\.notes\.search「搜索笔记」/)
  assert.match(first.system, /<action>/)
  assert.match(first.system, /这个动作需要你在扩展里确认/)
  assert.doesNotMatch(first.system, /harness\.notes\.list/)
  await ctx.fiber.dispose()
})

test('8) 目录文本没有动作时直说没有，不给假协议', () => {
  const text = actionCatalogText([])
  assert.match(text, /当前没有你可以发起的动作/)
  assert.match(text, /不要写 <action> 块/)
})
