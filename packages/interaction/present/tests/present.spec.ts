/**
 * present 的契约测试：协议拆分（正文不丢、块不进正文、不闭合是失败）、
 * 目录现读、校验失败写 `present/failed`、接受写 `present/action`、协议与实时状态分开。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { brandString } from '@new-harness/brand'
import { Context } from 'cordis'
import ContextRegistry from '@new-harness/context'
import RecordStore from '@new-harness/record'
import type { AgentId } from '@new-harness/agent'
import type { RecordId } from '@new-harness/record'
import { PresentSplitter, mountPresent, presentCatalogText } from '../src/index.ts'

/** 一行合法的 present。 */
const USAGE = '<present>{"form":"focused","by":"user","reason":"你要看用量","blocks":[{"state":"usage","params":{}}]}</present>'

test('1) 拆分：块从正文里剥掉，块外的字一个不丢，跨块到达也能拆', () => {
  const splitter = new PresentSplitter()
  let visible = ''
  const text = `先说一句。${USAGE}然后再说一句。`
  // 逐字符喂：标记一定被拆在多个块之间。
  for (const char of text) visible += splitter.push(char)
  visible += splitter.flush()
  assert.equal(visible, '先说一句。然后再说一句。')
  const payloads = splitter.take()
  assert.equal(payloads.length, 1)
  assert.equal(payloads[0]?.ok, true)
  assert.deepEqual(payloads[0]?.ok === true ? payloads[0].present.blocks : [], [{ state: 'usage', params: {} }])
})

test('2) 拆分：一次回复里的多段 present 都收下，顺序不变', () => {
  const splitter = new PresentSplitter()
  const second = '<present>{"form":"inline","by":"agent","reason":"顺手","blocks":[{"state":"files","params":{"path":"a.ts"}}]}</present>'
  const visible = splitter.push(`甲${USAGE}乙${second}丙`) + splitter.flush()
  assert.equal(visible, '甲乙丙')
  const payloads = splitter.take()
  assert.equal(payloads.length, 2)
  assert.equal(payloads[0]?.ok && payloads[0].present.form, 'focused')
  assert.equal(payloads[1]?.ok && payloads[1].present.form, 'inline')
})

test('3) 拆分：没闭合的块不算正文，记一条协议失败', () => {
  const splitter = new PresentSplitter()
  const visible = splitter.push('前面 <present>{"form":"inline"') + splitter.flush()
  assert.equal(visible, '前面 ')
  const payloads = splitter.take()
  assert.equal(payloads.length, 1)
  assert.equal(payloads[0]?.ok, false)
  assert.match(payloads[0]?.ok === false ? payloads[0].error : '', /没有闭合/)
})

test('4) 拆分：坏 JSON 与缺字段是协议失败，不是静默跳过', () => {
  const splitter = new PresentSplitter()
  splitter.push('<present>{"form":"inline","blocks":[]}</present><present>{oops</present>')
  const payloads = splitter.take()
  assert.equal(payloads.length, 2)
  assert.equal(payloads[0]?.ok, false)
  assert.match(payloads[0]?.ok === false ? payloads[0].error : '', /by/)
  assert.equal(payloads[1]?.ok, false)
  assert.match(payloads[1]?.ok === false ? payloads[1].error : '', /JSON/)
})

test('5) 目录由 owner 现读：没内容写成没有内容，标题与形态来自 owner', async () => {
  const ctx = new Context()
  await ctx.use(ContextRegistry)
  await ctx.use(RecordStore)
  mountPresent(ctx, { cwd: process.cwd() })
  const catalog = ctx.present.catalog('session-1')
  assert.deepEqual(catalog.map((entry) => entry.state), ['usage', 'tasks', 'files', 'subagents'])
  const usage = catalog.find((entry) => entry.state === 'usage')
  assert.equal(usage?.hasContent, false)
  assert.deepEqual(usage?.forms, ['inline', 'focused'])
  const subagents = catalog.find((entry) => entry.state === 'subagents')
  assert.deepEqual(subagents?.forms, ['inline', 'focused', 'ambient'])
  assert.equal(subagents?.lifetime, 'task')
  await ctx.fiber.dispose()
})

test('6) 接受写 present/action：寿命、环境文本都在事件里', async () => {
  const ctx = new Context()
  await ctx.use(ContextRegistry)
  await ctx.use(RecordStore)
  mountPresent(ctx, { cwd: process.cwd() })
  const record = ctx.records.create({ kind: 'memory' }, brandString<RecordId>('session-1'))
  const payload = {
    ok: true as const,
    present: {
      by: 'user' as const,
      reason: '用户要看子代理',
      form: 'ambient' as const,
      blocks: [{ state: 'subagents', params: {} }],
    },
  }
  await ctx.present.accept(record, payload)
  const events = record.events().filter((event) => event.type.startsWith('present/'))
  assert.equal(events.length, 1)
  const event = events[0]!
  assert.equal(event.type, 'present/action')
  const data = event.data as {
    by: string
    reason: string
    form: string
    blocks: readonly { state: string; lifetime: string; hadContent: boolean; text?: string }[]
  }
  assert.equal(data.by, 'user')
  assert.equal(data.form, 'ambient')
  assert.equal(data.blocks[0]?.state, 'subagents')
  assert.equal(data.blocks[0]?.lifetime, 'task')
  // 子代理这一刻没有在运行：空态块不跟随状态结束收，壳据此决定要不要观察。
  assert.equal(data.blocks[0]?.hadContent, false)
  assert.match(data.blocks[0]?.text ?? '', /子代理/)
  await ctx.fiber.dispose()
})

test('7) 状态不存在与形态不可用都写 present/failed，失败可见', async () => {
  const ctx = new Context()
  await ctx.use(ContextRegistry)
  await ctx.use(RecordStore)
  mountPresent(ctx, { cwd: process.cwd() })
  const record = ctx.records.create({ kind: 'memory' }, brandString<RecordId>('session-2'))
  await ctx.present.accept(record, {
    ok: true,
    present: { by: 'agent', reason: '试试', form: 'focused', blocks: [{ state: 'frobnicate', params: {} }] },
  })
  await ctx.present.accept(record, {
    ok: true,
    present: { by: 'agent', reason: '试试', form: 'ambient', blocks: [{ state: 'usage', params: {} }] },
  })
  const failures = record.events().filter((event) => event.type === 'present/failed')
  assert.equal(failures.length, 2)
  const first = failures[0]!.data as { error: string }
  const second = failures[1]!.data as { error: string }
  assert.match(first.error, /没有「frobnicate」这个状态/)
  assert.match(second.error, /不支持 ambient/)
  await ctx.fiber.dispose()
})

test('8) 用量变化只更新请求里的状态，目录与协议保持稳定', async () => {
  const ctx = new Context()
  await ctx.use(ContextRegistry)
  await ctx.use(RecordStore)
  mountPresent(ctx, { cwd: process.cwd() })
  const recordId = brandString<RecordId>('session-3')
  const record = ctx.records.create({ kind: 'memory' }, recordId)
  const first = ctx.context.assemble({ agentId: brandString<AgentId>('a1'), recordId })
  assert.match(first.system, /usage「用量」：inline \/ focused/)
  assert.match(first.system, /files「文件」.*参数.*path/)
  await record.append('assistant/attempt', {
    step: 1,
    attempt: 1,
    provider: 'p',
    model: 'm',
    outcome: 'completed',
  })
  const second = ctx.context.assemble({ agentId: brandString<AgentId>('a1'), recordId })
  assert.equal(first.system, second.system)
  assert.deepEqual(first.sections, second.sections)
  assert.match(first.injected[0]!, /present usage: 没有内容/)
  assert.match(second.injected[0]!, /present usage: 有内容（1 次模型调用）/)
  assert.deepEqual(second.messages, [{ role: 'user', content: second.injected[0] }])
  await ctx.fiber.dispose()
})

test('9) 目录文本把协议写清楚：三项检查与触发者都在', () => {
  const text = presentCatalogText([
    {
      state: 'usage',
      title: '用量',
      forms: ['inline', 'focused'],
      lifetime: 'session',
      hasContent: true,
      detail: '2 次模型调用',
    },
  ])
  assert.match(text, /<present>/)
  assert.match(text, /状态存在、形态可用、壳画得出/)
  assert.match(text, /user = 用户要你看的；agent = 你自己判断/)
  assert.match(text, /用户说「看下 X」「打开 X」时/)
  assert.match(text, /没有内容的状态照样可以 present/)
  assert.match(text, /present 不是工具调用/)
  assert.match(text, /usage「用量」：inline \/ focused/)
  assert.doesNotMatch(text, /2 次模型调用/)
})

test('10) 一个 owner 每次组装只读一次，读取失败直接抛出', async () => {
  const ctx = new Context()
  await ctx.use(ContextRegistry)
  await ctx.use(RecordStore)
  const failure = new Error('owner unavailable')
  let reads = 0
  mountPresent(ctx, {
    cwd: process.cwd(),
    owners: [{
      state: 'build',
      title: '构建',
      forms: ['inline'],
      lifetime: 'task',
      inspect() {
        if (++reads === 2) throw failure
        return { hasContent: false, detail: 'waiting for input' }
      },
    }],
  })
  const input = { agentId: brandString<AgentId>('a1'), recordId: brandString<RecordId>('r1') }
  const first = ctx.context.assemble(input)
  assert.equal(reads, 1)
  assert.doesNotMatch(first.system, /waiting for input/)
  assert.match(first.injected[0]!, /present build: 没有内容（waiting for input）/)
  assert.throws(() => ctx.context.assemble(input), (error: unknown) => error === failure)
  await ctx.fiber.dispose()
})
