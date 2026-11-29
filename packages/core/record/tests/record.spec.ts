/**
 * record 包的契约测试：提交校验、派生历史、表面替换、fork，以及 store service。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { brandString } from '@new-harness/brand'
import { Context } from 'cordis'
import RecordStore from '../src/index.ts'
import type { CallId, Message, RecordEvent, RecordId } from '../src/index.ts'

const rid = (raw: string): RecordId => brandString<RecordId>(raw)
const cid = (raw: string): CallId => brandString<CallId>(raw)

declare module '@new-harness/record/types' {
  interface RecordEventMap {
    'test/note': { text: string }
  }
}

/** 在全新 context 上启动一个 store。 */
async function boot(): Promise<Context> {
  const ctx = new Context()
  await ctx.use(RecordStore)
  return ctx
}

test('append assigns dense seq and time, and commits an immutable event', async () => {
  const ctx = await boot()
  const record = ctx.records.create(rid('r1'))
  const first = record.append('user/message', { content: 'hello' })
  const second = record.append('assistant/message', { content: 'hi' })

  assert.equal(first.seq, 0)
  assert.equal(second.seq, 1)
  assert.equal(record.seq, 2)
  assert.ok(Number.isInteger(first.time))
  assert.ok(Object.isFrozen(first))
  assert.ok(Object.isFrozen(first.data))
  assert.equal(record.eventAt(1)?.type, 'assistant/message')
  assert.equal(record.eventAt(2), undefined)
})

test('append rejects payloads that JSON cannot round-trip', async () => {
  const ctx = await boot()
  const record = ctx.records.create(rid('r2'))

  const cyclic: { self?: unknown } = {}
  cyclic.self = cyclic
  const sparse = new Array(2)
  sparse[1] = 'x'

  const cases: Array<[string, unknown]> = [
    ['bigint', 1n],
    ['function', () => 1],
    ['undefined field', { keep: undefined }],
    ['nan', Number.NaN],
    ['infinity', Number.POSITIVE_INFINITY],
    ['cycle', cyclic],
    ['sparse array', sparse],
    ['date', new Date()],
  ]
  for (const [label, data] of cases) {
    assert.throws(
      () => record.append('user/message', data as never),
      /not lossless JSON/,
      label,
    )
  }
  assert.equal(record.seq, 0, 'rejected payloads must not be committed')
})

test('the log copies payloads, so caller mutation cannot rewrite history', async () => {
  const ctx = await boot()
  const record = ctx.records.create(rid('r3'))
  const payload = { content: 'original' }
  record.append('user/message', payload)
  payload.content = 'mutated'

  assert.deepEqual(record.events()[0]?.data, { content: 'original' })
  const snapshot = record.events()
  record.append('assistant/message', { content: 'next' })
  assert.equal(snapshot.length, 1, 'earlier snapshots stay stable')
})

test('deriveMessages applies the built-in projections in seq order', async () => {
  const ctx = await boot()
  const record = ctx.records.create(rid('r4'))
  record.append('user/message', { content: 'q' })
  record.append('assistant/message', { content: 'a' })
  record.append('tool/result', { callId: cid('c1'), content: 'ok' })

  assert.deepEqual(record.deriveMessages(), [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: 'a' },
    { role: 'tool', callId: cid('c1'), content: 'ok' },
  ])
})

test('user content blocks survive derivation, plain text keeps the old shape', async () => {
  const ctx = await boot()
  const record = ctx.records.create(rid('r4b'))
  record.append('user/message', { content: '看图' })
  record.append('user/message', {
    content: '看图',
    blocks: [
      { type: 'text', text: '看图' },
      { type: 'image', mediaType: 'image/png', data: 'AAAA' },
    ],
  })

  assert.deepEqual(record.deriveMessages(), [
    { role: 'user', content: '看图' },
    {
      role: 'user',
      content: '看图',
      blocks: [
        { type: 'text', text: '看图' },
        { type: 'image', mediaType: 'image/png', data: 'AAAA' },
      ],
    },
  ])
  assert.ok(Object.isFrozen(record.events()[1]?.data), '带块的事件负载同样被冻结')
})

test('custom projections override built-ins and can be unregistered', async () => {
  const ctx = await boot()
  const record = ctx.records.create(rid('r5'))
  record.append('user/message', { content: 'hidden by policy' })

  const off = ctx.records.registerProjection('user/message', () => undefined)
  assert.deepEqual(record.deriveMessages(), [])
  off()
  assert.deepEqual(record.deriveMessages(), [{ role: 'user', content: 'hidden by policy' }])
})

test('undeclared-projection events stay in the log and out of history', async () => {
  const ctx = await boot()
  const record = ctx.records.create(rid('r6'))
  record.append('test/note', { text: 'memo' })
  assert.equal(record.seq, 1)
  assert.deepEqual(record.deriveMessages(), [])

  ctx.records.registerProjection('test/note', (event) => ({
    role: 'assistant',
    content: (event.data as { text: string }).text,
  }))
  assert.deepEqual(record.deriveMessages(), [{ role: 'assistant', content: 'memo' }])
})

test('surface replace hides a committed range without deleting it', async () => {
  const ctx = await boot()
  const record = ctx.records.create(rid('r7'))
  record.append('user/message', { content: 'one' })
  record.append('assistant/message', { content: 'two' })
  record.append('user/message', { content: 'three' })
  record.append('assistant/message', { content: 'summary' }, { surface: 'replace', startSeq: 0, endSeq: 1 })

  assert.deepEqual(record.deriveMessages(), [
    { role: 'user', content: 'three' },
    { role: 'assistant', content: 'summary' },
  ])
  assert.equal(record.events().length, 4, 'replaced events remain in the log')
})

test('surface replace validates its range', async () => {
  const ctx = await boot()
  const record = ctx.records.create(rid('r8'))
  record.append('user/message', { content: 'only' })

  assert.throws(
    () => record.append('assistant/message', { content: 'x' }, { surface: 'replace', startSeq: 0, endSeq: 1 }),
    /outside the committed log/,
  )
  assert.throws(
    () => record.append('assistant/message', { content: 'x' }, { surface: 'replace', startSeq: 0 }),
    /needs both/,
  )
  assert.throws(
    () => record.append('assistant/message', { content: 'x' }, { surface: 'replace', startSeq: 1, endSeq: 0 }),
    /outside the committed log/,
  )
})

test('fork copies the prefix and leaves the parent untouched', async () => {
  const ctx = await boot()
  const parent = ctx.records.create(rid('r9'))
  parent.append('user/message', { content: 'one' })
  parent.append('assistant/message', { content: 'two' })

  const child = parent.fork()
  assert.notEqual(child.id, parent.id)
  assert.deepEqual(child.events(), parent.events())
  assert.equal(child.meta.forkedFrom, 'r9')
  assert.equal(child.meta.inheritedEventCount, 2)

  child.append('user/message', { content: 'child-only' })
  assert.equal(parent.seq, 2, 'child appends must not reach the parent')
  assert.equal(child.seq, 3)
})

test('fork honours a boundary and rejects one outside the log', async () => {
  const ctx = await boot()
  const parent = ctx.records.create(rid('r10'))
  parent.append('user/message', { content: 'one' })
  parent.append('assistant/message', { content: 'two' })

  const child = parent.fork(0)
  assert.equal(child.seq, 1)
  assert.equal(child.meta.inheritedEventCount, 1)
  assert.throws(() => parent.fork(2), /outside the committed log/)
  assert.throws(() => parent.fork(-2), /outside the committed log/)
})

test('store creates, lists, removes, and rejects duplicate ids', async () => {
  const ctx = await boot()
  const auto = ctx.records.create()
  assert.match(auto.id, /^record-\d+$/)
  assert.throws(() => ctx.records.create(auto.id), /already exists/)

  ctx.records.create(rid('named'))
  assert.deepEqual(ctx.records.list().map((record) => record.id), [auto.id, 'named'])
  assert.ok(Object.isFrozen(ctx.records.list()))

  ctx.records.remove(rid('named'))
  assert.equal(ctx.records.get(rid('named')), undefined)
  assert.deepEqual(ctx.records.list().map((record) => record.id), [auto.id])
})

test('record/append publishes every committed event', async () => {
  const ctx = await boot()
  const record = ctx.records.create(rid('r12'))
  const seen: Array<[string, number]> = []
  ctx.on('record/append', (subject, event) => {
    seen.push([subject.id, event.seq])
  })
  record.append('user/message', { content: 'a' })
  record.append('assistant/message', { content: 'b' })

  assert.deepEqual(seen, [['r12', 0], ['r12', 1]])
})

test('empty records derive nothing and fork into an empty child', async () => {
  const ctx = await boot()
  const record = ctx.records.create(rid('r13'))
  assert.deepEqual(record.deriveMessages(), [])
  const child = record.fork()
  assert.equal(child.seq, 0)
  assert.equal(child.meta.inheritedEventCount, 0)
  assert.throws(() => record.fork(1), /outside the committed log/)
})

test('derived messages are detached snapshots', async () => {
  const ctx = await boot()
  const record = ctx.records.create(rid('r14'))
  record.append('user/message', { content: 'first' })
  const before = record.deriveMessages()
  record.append('user/message', { content: 'second' })
  assert.equal(before.length, 1)
  assert.deepEqual(before, [{ role: 'user', content: 'first' }])
  assert.ok(Object.isFrozen(before))
})


test('assistant tool calls round-trip through the projection', async () => {
  const ctx = await boot()
  const record = ctx.records.create(rid('r15'))
  const callId = cid('call-1')
  record.append('assistant/message', {
    content: '',
    toolCalls: [{ callId, name: 'read', arguments: '{"path":"a.txt"}' }],
  })

  assert.deepEqual(record.deriveMessages(), [{
    role: 'assistant',
    content: '',
    toolCalls: [{ callId, name: 'read', arguments: '{"path":"a.txt"}' }],
  }])
})

test('tool results preserve isError in the projection', async () => {
  const ctx = await boot()
  const record = ctx.records.create(rid('r16'))
  const callId = cid('call-err')
  record.append('tool/result', { callId, content: 'boom', isError: true })

  assert.deepEqual(record.deriveMessages(), [{ role: 'tool', callId, content: 'boom', isError: true }])
})// 让编译器仍然使用导出的 event 类型。
const eventCheck: RecordEvent | undefined = undefined
void eventCheck
const messageCheck: Message | undefined = undefined
void messageCheck

test('fork inherits hidden replace ranges that were already active at the boundary', async () => {
  const ctx = await boot()
  const record = ctx.records.create(rid('r17'))
  record.append('user/message', { content: 'a' })
  record.append('assistant/message', { content: 'b' })
  record.append('user/message', { content: 'c' })
  record.append('user/message', { content: 'summary' }, {
    surface: 'replace',
    startSeq: 0,
    endSeq: 1,
  })

  assert.deepEqual(record.deriveMessages(), [
    { role: 'user', content: 'c' },
    { role: 'user', content: 'summary' },
  ])
  assert.deepEqual(record.fork().deriveMessages(), [
    { role: 'user', content: 'c' },
    { role: 'user', content: 'summary' },
  ])
  // 在替换 event 之前 fork：替换尚未发生，原始历史应当可见。
  assert.deepEqual(record.fork(2).deriveMessages(), [
    { role: 'user', content: 'a' },
    { role: 'assistant', content: 'b' },
    { role: 'user', content: 'c' },
  ])
})

test('fork skips auto ids that were explicitly created', async () => {
  const ctx = await boot()
  ctx.records.create(rid('record-1'))
  const parent = ctx.records.create(rid('parent'))
  parent.append('user/message', { content: 'x' })

  const child = parent.fork()
  assert.notEqual(String(child.id), 'record-1')
  assert.equal(ctx.records.get(child.id), child)
  assert.equal(ctx.records.get(rid('record-1'))?.events().length, 0)
})

test('remove detaches the record: append throws and no further events are published', async () => {
  const ctx = await boot()
  const record = ctx.records.create(rid('r18'))
  const seen: string[] = []
  ctx.on('record/append', (observed, event) => seen.push(`${String(observed.id)}:${event.seq}`))

  record.append('user/message', { content: 'a' })
  ctx.records.remove(record.id)

  assert.equal(ctx.records.get(record.id), undefined)
  assert.throws(
    () => record.append('user/message', { content: 'b' }),
    /has been removed from its store/,
  )
  assert.deepEqual(seen, [`${String(record.id)}:0`])
  // 已提交日志仍可读。
  assert.deepEqual(record.deriveMessages(), [{ role: 'user', content: 'a' }])
})

test('request/header 可带本步工具名，省略时形状与旧日志一致', async () => {
  const ctx = await boot()
  const record = ctx.records.create(rid('r19'))

  const withTools = record.append('request/header', {
    step: 1,
    provider: 'p',
    model: 'm',
    tools: ['read', 'write'],
  })
  assert.deepEqual(withTools.data, {
    step: 1,
    provider: 'p',
    model: 'm',
    tools: ['read', 'write'],
  })

  const withoutTools = record.append('request/header', { step: 2, provider: 'p', model: 'm' })
  assert.deepEqual(withoutTools.data, { step: 2, provider: 'p', model: 'm' })

  // 请求头只进日志，不投影进模型历史。
  assert.deepEqual(record.deriveMessages(), [])
  await ctx.fiber.dispose()
})