/**
 * record 包的契约测试：提交校验、派生历史（含替换折叠与 C1-C7/C4b/C5）、悬空调用修复、
 * fork，以及 store service。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { brandString } from '@new-harness/brand'
import { AttachmentService, fileExtension } from '@new-harness/attachment'
import type { FileAttachmentRef, ImageAttachmentRef } from '@new-harness/attachment'
import { Context } from 'cordis'
import RecordStore, {
  REPLACEMENT_EVENT_TYPES,
  deriveMessageEntries,
  deriveMessagesFromEvents,
  repairDanglingToolCalls,
} from '../src/index.ts'
import type {
  CallId,
  Message,
  RecordEvent,
  RecordEventMap,
  RecordId,
} from '../src/index.ts'

const rid = (raw: string): RecordId => brandString<RecordId>(raw)
const cid = (raw: string): CallId => brandString<CallId>(raw)

declare module '@new-harness/record/types' {
  interface RecordEventMap {
    'test/note': { text: string }
  }
}

/**
 * 一条检查点事件的完整负载。
 *
 * `compaction/checkpoint` 的类型由压缩包通过模块合并声明进 `RecordEventMap`，record
 * 只认 `REPLACEMENT_EVENT_TYPES` 里的类型字符串与 `replace` 形状；这里按声明形状给
 * 全量字段，缺字段会被 tsc 拒绝。
 * @param startSeq - 跨度起点。
 * @param endSeq - 跨度终点。
 * @param message - 替换消息。
 * @returns 可交给 `append()` 的检查点负载。
 */
function checkpointData(
  startSeq: number,
  endSeq: number,
  message: Message,
): RecordEventMap['compaction/checkpoint'] {
  return {
    replace: { startSeq, endSeq, message },
    trigger: 'pressure',
    turn: 1,
    step: 1,
    provider: 'summary',
    model: 'summary-1',
    historyBeforeTokens: 0,
    historyAfterTokens: 0,
  }
}

/**
 * 一条修剪事件的完整负载。
 * @param startSeq - 跨度起点。
 * @param endSeq - 跨度终点。
 * @param message - 替换消息。
 * @returns 可交给 `append()` 的修剪负载。
 */
function pruneData(
  startSeq: number,
  endSeq: number,
  message: Message,
): RecordEventMap['compaction/prune'] {
  return {
    replace: { startSeq, endSeq, message },
    historyBeforeTokens: 0,
    historyAfterTokens: 0,
    turn: 1,
    step: 1,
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
  const record = ctx.records.create({ kind: 'memory' }, rid('r1'))
  const first = await record.append('user/message', { content: 'hello' })
  const second = await record.append('assistant/message', { content: 'hi' })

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
  const record = ctx.records.create({ kind: 'memory' }, rid('r2'))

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
    await assert.rejects(() => record.append('user/message', data as never),
      /not lossless JSON/,
      label,
    )
  }
  assert.equal(record.seq, 0, 'rejected payloads must not be committed')
})

test('the log copies payloads, so caller mutation cannot rewrite history', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('r3'))
  const payload = { content: 'original' }
  await record.append('user/message', payload)
  payload.content = 'mutated'

  assert.deepEqual(record.events()[0]?.data, { content: 'original' })
  const snapshot = record.events()
  await record.append('assistant/message', { content: 'next' })
  assert.equal(snapshot.length, 1, 'earlier snapshots stay stable')
})

test('deriveMessages 按 seq 顺序派生三种内置消息事件', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('r4'))
  await record.append('user/message', { content: 'q' })
  await record.append('assistant/message', { content: 'a' })
  await record.append('tool/result', { callId: cid('c1'), content: 'ok' })

  assert.deepEqual(record.deriveMessages(), [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: 'a' },
    { role: 'tool', callId: cid('c1'), content: 'ok' },
  ])
})

test('user content blocks survive derivation, plain text keeps the old shape', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('r4b'))
  await record.append('user/message', { content: '看图' })
  const inline = { type: 'image', mediaType: 'image/png', data: 'AAAA' } as const
  await assert.rejects(() => record.append('user/message', {
      content: '看图',
      blocks: [{ type: 'text', text: '看图' }, inline],
    } as never),
    /appendUserMessage\(\)/,
    '同步 append 不能把 base64 写进日志',
  )
  // appendUserMessage 也不再接受内联字节：图片必须先存成引用。
  await assert.rejects(
    () => record.appendUserMessage({
      content: '看图',
      blocks: [{ type: 'text', text: '看图' }, inline],
    } as never),
    /inline base64 is no longer accepted/,
  )

  assert.deepEqual(record.deriveMessages(), [{ role: 'user', content: '看图' }])
  assert.equal(record.events()[1], undefined, '被拒绝的写入不产生 event')
  assert.ok(Object.isFrozen(record.events()[0]?.data))
})

test('appendUserMessage 只接受图片引用，内联 base64 被拒绝', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('r4c'))
  const ref: ImageAttachmentRef = {
    id: 'a'.repeat(64),
    mediaType: 'image/png',
    size: 3,
    sha256: 'a'.repeat(64),
    name: 'cat.png',
  }
  const event = await record.appendUserMessage({
    content: '看图',
    blocks: [
      { type: 'text', text: '看图' },
      { type: 'image', attachment: ref },
    ],
  })

  assert.deepEqual(event.data.blocks, [
    { type: 'text', text: '看图' },
    { type: 'image', attachment: ref },
  ])
  assert.deepEqual(record.deriveMessages(), [{
    role: 'user',
    content: '看图',
    blocks: [{ type: 'text', text: '看图' }, { type: 'image', attachment: ref }],
  }])

  // 派生出来的消息（带引用）可以原样写回，不需要解析。
  await record.appendUserMessage({ content: '再看', blocks: [{ type: 'image', attachment: ref }] })
  const replayed = record.events().at(-1)?.data as { blocks: readonly { attachment: ImageAttachmentRef }[] }
  assert.deepEqual(replayed.blocks[0]?.attachment, ref)
})

test('appendUserMessage 接受文件引用：归一成引用块，派生与回放保留；半截引用被拒绝', async () => {
  const ctx = await boot()
  new StubAttachments(ctx)
  const record = ctx.records.create({ kind: 'memory' }, rid('r4e'))
  const attachment = {
    id: 'c'.repeat(64),
    mediaType: 'text/plain',
    size: 5,
    sha256: 'c'.repeat(64),
    name: 'notes.txt',
    path: `/home/attachments/${'c'.repeat(64)}.txt`,
  }

  const event = await record.appendUserMessage({
    content: '看文件',
    blocks: [
      { type: 'text', text: '看文件' },
      { type: 'file', attachment },
    ],
  })
  assert.deepEqual(event.data.blocks, [
    { type: 'text', text: '看文件' },
    { type: 'file', attachment },
  ])
  assert.deepEqual(record.deriveMessages(), [{
    role: 'user',
    content: '看文件',
    blocks: [
      { type: 'text', text: '看文件' },
      { type: 'file', attachment },
    ],
  }])

  // 派生出来的消息（带引用）可以原样写回。
  await record.appendUserMessage({ content: '再看', blocks: [{ type: 'file', attachment }] })
  const replayed = record.events().at(-1)?.data as { blocks: readonly { attachment: unknown }[] }
  assert.deepEqual(replayed.blocks[0]?.attachment, attachment)

  // 文件没有“内联字节 → 引用”的归一：半截引用必须被拒绝，不能写进日志。
  await assert.rejects(
    () => record.appendUserMessage({
      content: '坏引用',
      blocks: [{ type: 'file', attachment: { ...attachment, sha256: 'not-a-hash' } }],
    }),
    /complete file attachment reference/,
  )
  assert.equal(record.events().at(-1)?.type, 'user/message')
})

test('appendUserMessage 在无附件服务时纯文本仍可写', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('r4d'))
  await record.appendUserMessage({ content: 'hi' })
  assert.deepEqual(record.deriveMessages(), [{ role: 'user', content: 'hi' }])
})

/** 只保存在内存里的附件 provider，供 record 归一测试使用。 */
class StubAttachments extends AttachmentService {
  /** 写入过的引用，按顺序。 */
  readonly refs: ImageAttachmentRef[] = []
  /** sha256 → base64 字节。 */
  readonly bytes = new Map<string, string>()

  /**
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx)
  }

  /** 桩不落盘；目录只用来让引用里的路径有来源。 */
  readonly fileDirectory = '/home/attachments'

  /**
   * @param ref - 除 `path` 之外的文件身份。
   * @returns 与 `storeFile()` 同源的绝对路径。
   */
  fileLocation(ref: Omit<FileAttachmentRef, 'path'>): string {
    return `${this.fileDirectory}/${ref.sha256}${fileExtension(ref.mediaType)}`
  }

  /**
   * @param ref - 已校验的引用。
   * @param data - 解码后的字节。
   */
  protected async store(ref: ImageAttachmentRef, data: Uint8Array): Promise<void> {
    this.refs.push(ref)
    this.bytes.set(ref.sha256, Buffer.from(data).toString('base64'))
  }

  /**
   * @param ref - 要读取的引用。
   * @returns 存进去的 MIME 与字节。
   */
  async read(ref: ImageAttachmentRef): Promise<{ mediaType: 'image/png'; data: string }> {
    return { mediaType: 'image/png', data: this.bytes.get(ref.sha256) ?? '' }
  }

  /**
   * @param ref - 要检查的引用。
   * @returns 是否写过该引用。
   */
  async has(ref: ImageAttachmentRef): Promise<boolean> {
    return this.bytes.has(ref.sha256)
  }

  /**
   * @param _ref - 已校验的文件引用。
   * @param _data - 解码后的字节。
   */
  protected async storeFile(_ref: FileAttachmentRef, _data: Uint8Array): Promise<void> {}

  /**
   * @param ref - 要读取的文件引用。
   * @returns 空的文本字节。
   */
  async readFile(ref: FileAttachmentRef): Promise<{ mediaType: string; data: string }> {
    return { mediaType: ref.mediaType, data: '' }
  }
}

test('C1) 替换输出在跨度起点：跨度内事件不投影，跨度后事件保持原序', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('c1'))
  await record.append('user/message', { content: 'q' })
  await record.append('assistant/message', {
    content: '',
    toolCalls: [{ callId: cid('call-1'), name: 'read', arguments: '{}' }],
  })
  await record.append('tool/result', { callId: cid('call-1'), content: 'ok' })
  await record.append('assistant/message', { content: 'a' })
  const checkpoint = await record.append(
    'compaction/checkpoint',
    checkpointData(0, 3, { role: 'user', content: '[checkpoint]' }),
  )
  await record.append('user/message', { content: 'next' })

  const entries = deriveMessageEntries(record.events())
  assert.deepEqual(entries.map((entry) => entry.seq), [0, checkpoint.seq + 1])
  assert.deepEqual(entries[0]?.message, { role: 'user', content: '[checkpoint]' })
  assert.deepEqual(entries[1]?.message, { role: 'user', content: 'next' })
  // 派生消息与条目同源：跨度内的事件与两条替换事件自身都不进历史。
  assert.deepEqual(record.deriveMessages(), [
    { role: 'user', content: '[checkpoint]' },
    { role: 'user', content: 'next' },
  ])
})

test('C2) 后一条替换覆盖前一条跨度时，前一条不输出（吸收）', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('c2'))
  await record.append('user/message', { content: 'q' })
  await record.append('assistant/message', { content: 'a' })
  await record.append(
    'compaction/checkpoint',
    checkpointData(0, 1, { role: 'user', content: '[first]' }),
  )
  await record.append('user/message', { content: 'q2' })
  await record.append('assistant/message', { content: 'a2' })
  const second = await record.append(
    'compaction/checkpoint',
    checkpointData(0, 4, { role: 'user', content: '[second]' }),
  )

  const entries = deriveMessageEntries(record.events())
  assert.equal(entries.length, 1)
  assert.deepEqual(entries[0], { seq: 0, message: { role: 'user', content: '[second]' } })
  assert.equal(entries[0]?.seq, 0)
  // 第二条替换事件自身仍在日志里，只是不投影。
  assert.equal(record.eventAt(second.seq)?.type, 'compaction/checkpoint')
})

test('C3) 生效替换跨度相交：折叠抛错并点名两个替换事件的 seq（反向包含不算吸收）', async () => {
  const time = Date.now()
  const events: RecordEvent[] = [
    { seq: 0, time, type: 'user/message', data: { content: 'q' } },
    { seq: 1, time, type: 'assistant/message', data: { content: 'a' } },
    { seq: 2, time, type: 'user/message', data: { content: 'q2' } },
    { seq: 3, time, type: 'assistant/message', data: { content: 'a2' } },
    {
      seq: 4,
      time,
      type: 'compaction/checkpoint',
      data: checkpointData(0, 2, { role: 'user', content: '[first]' }),
    },
    { seq: 5, time, type: 'user/message', data: { content: 'q3' } },
    {
      seq: 6,
      time,
      type: 'compaction/checkpoint',
      data: checkpointData(2, 5, { role: 'user', content: '[second]' }),
    },
  ]

  assert.throws(
    () => deriveMessageEntries(events),
    (error: unknown) => {
      const text = error instanceof Error ? error.message : String(error)
      assert.match(text, /intersecting spans/)
      assert.match(text, /seq 4/)
      assert.match(text, /seq 6/)
      return true
    },
  )

  // 吸收只认「后一条包含前一条」；早的宽跨度不吸收晚的窄跨度，两条都生效。
  const reverse: RecordEvent[] = [
    { seq: 0, time, type: 'user/message', data: { content: 'q' } },
    { seq: 1, time, type: 'user/message', data: { content: 'q2' } },
    { seq: 2, time, type: 'user/message', data: { content: 'q3' } },
    {
      seq: 3,
      time,
      type: 'compaction/checkpoint',
      data: checkpointData(0, 2, { role: 'user', content: '[wide]' }),
    },
    {
      seq: 4,
      time,
      type: 'compaction/checkpoint',
      data: checkpointData(1, 1, { role: 'user', content: '[inner]' }),
    },
  ]
  assert.throws(() => deriveMessageEntries(reverse), /seq 3 and seq 4/)
})

test('C4) append 拒绝越界、倒置与不早于自身的替换跨度', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('c4'))
  await record.append('user/message', { content: 'q' })
  await record.append('assistant/message', { content: 'a' })

  const cases: Array<[string, { startSeq: number; endSeq: number; message: Message }, RegExp]> = [
    ['endSeq 不小于替换事件 seq', { startSeq: 0, endSeq: 2, message: { role: 'user', content: '[x]' } }, /must be less than the replacement event seq 2/],
    ['startSeq 大于 endSeq', { startSeq: 2, endSeq: 1, message: { role: 'user', content: '[x]' } }, /must not be greater than replace\.endSeq/],
    ['startSeq 为负', { startSeq: -1, endSeq: 1, message: { role: 'user', content: '[x]' } }, /replace\.startSeq must be a non-negative integer/],
    ['endSeq 为负', { startSeq: 0, endSeq: -1, message: { role: 'user', content: '[x]' } }, /replace\.endSeq must be a non-negative integer/],
    ['startSeq 不是整数', { startSeq: 0.5, endSeq: 1, message: { role: 'user', content: '[x]' } }, /replace\.startSeq must be a non-negative integer/],
  ]
  for (const [label, replace, expected] of cases) {
    await assert.rejects(() => record.append(
        'compaction/checkpoint',
        checkpointData(replace.startSeq, replace.endSeq, replace.message),
      ),
      expected,
      label,
    )
  }
  assert.equal(record.seq, 2, '被拒绝的替换不产生 event')
})

test('C4b) replace 出现在 REPLACEMENT_EVENT_TYPES 之外的事件类型上被拒绝', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('c4b'))
  await record.append('user/message', { content: 'q' })

  await assert.rejects(() => record.append('test/note', {
      text: 'memo',
      replace: { startSeq: 0, endSeq: 0, message: { role: 'user', content: '[x]' } },
    } as never),
    /must not carry replace/,
  )
  assert.equal(record.seq, 1)
  // 白名单本身是封闭表：只有压缩的两个事件类型。
  assert.deepEqual([...REPLACEMENT_EVENT_TYPES], ['compaction/prune', 'compaction/checkpoint'])
})

test('C5) 替换消息按 Message 联合校验：tool 必须带 callId，user 不得带 toolCalls', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('c5'))
  await record.append('user/message', { content: 'q' })
  await record.append('assistant/message', { content: 'a' })

  await assert.rejects(() => record.append(
      'compaction/checkpoint',
      checkpointData(0, 1, { role: 'tool', content: 'ok' } as never),
    ),
    /tool role needs a non-empty callId/,
  )
  await assert.rejects(() => record.append(
      'compaction/checkpoint',
      checkpointData(0, 1, {
        role: 'user',
        content: '[x]',
        toolCalls: [{ callId: cid('c1'), name: 'read', arguments: '{}' }],
      } as never),
    ),
    /cannot be a user message with toolCalls/,
  )
  // 合法的 tool 替换消息可以写进日志并参与折叠。
  const prune = await record.append(
    'compaction/prune',
    pruneData(0, 0, { role: 'tool', callId: cid('c1'), content: 'trimmed' }),
  )
  assert.equal(record.eventAt(prune.seq)?.type, 'compaction/prune')
  assert.deepEqual(record.deriveMessages(), [
    { role: 'tool', callId: cid('c1'), content: 'trimmed' },
    { role: 'assistant', content: 'a' },
  ])
})

test('C6) deriveMessages() 委托折叠；切片不从 seq 0 开始直接抛错', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('c6'))
  await record.append('user/message', { content: 'q' })
  await record.append('assistant/message', { content: 'a' })
  await record.append(
    'compaction/checkpoint',
    checkpointData(0, 1, { role: 'user', content: '[checkpoint]' }),
  )

  assert.deepEqual(deriveMessagesFromEvents(record.events()), record.deriveMessages())
  assert.deepEqual(deriveMessagesFromEvents(record.events()), [{ role: 'user', content: '[checkpoint]' }])
  assert.throws(
    () => deriveMessagesFromEvents(record.events().slice(1)),
    /dense prefix starting at seq 0/,
  )
  assert.throws(
    () => deriveMessageEntries(record.events().slice(2)),
    /dense prefix starting at seq 0/,
  )
})

test('C7) fork 在替换事件之前/之后：前缀分别给出未压缩历史与检查点视图，seq 不重编号', async () => {
  const ctx = await boot()
  const parent = ctx.records.create({ kind: 'memory' }, rid('c7'))
  await parent.append('user/message', { content: 'q' })
  await parent.append('assistant/message', { content: 'a' })
  const checkpoint = await parent.append(
    'compaction/checkpoint',
    checkpointData(0, 1, { role: 'user', content: '[checkpoint]' }),
  )
  await parent.append('user/message', { content: 'next' })

  // 边界 < 替换事件 seq：前缀里没有检查点，读到的是原始历史。
  const before = parent.fork({ kind: 'memory' }, checkpoint.seq - 1)
  assert.deepEqual(before.deriveMessages(), [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: 'a' },
  ])

  // 边界 = 替换事件 seq：检查点视图，条目位置仍是跨度起点。
  const at = parent.fork({ kind: 'memory' }, checkpoint.seq)
  assert.deepEqual(at.deriveMessages(), [{ role: 'user', content: '[checkpoint]' }])
  assert.deepEqual(deriveMessageEntries(at.events()).map((entry) => entry.seq), [0])

  // 边界在替换之后：检查点视图加上后续消息。
  const after = parent.fork({ kind: 'memory' }, )
  assert.deepEqual(after.deriveMessages(), [
    { role: 'user', content: '[checkpoint]' },
    { role: 'user', content: 'next' },
  ])
})

test('fork copies the prefix and leaves the parent untouched', async () => {
  const ctx = await boot()
  const parent = ctx.records.create({ kind: 'memory' }, rid('r9'))
  await parent.append('user/message', { content: 'one' })
  await parent.append('assistant/message', { content: 'two' })

  const child = parent.fork({ kind: 'memory' }, )
  assert.notEqual(child.id, parent.id)
  assert.deepEqual(child.events(), parent.events())
  assert.equal(child.meta.forkedFrom, 'r9')
  assert.equal(child.meta.inheritedEventCount, 2)

  await child.append('user/message', { content: 'child-only' })
  assert.equal(parent.seq, 2, 'child appends must not reach the parent')
  assert.equal(child.seq, 3)
})

test('fork honours a boundary and rejects one outside the log', async () => {
  const ctx = await boot()
  const parent = ctx.records.create({ kind: 'memory' }, rid('r10'))
  await parent.append('user/message', { content: 'one' })
  await parent.append('assistant/message', { content: 'two' })

  const child = parent.fork({ kind: 'memory' }, 0)
  assert.equal(child.seq, 1)
  assert.equal(child.meta.inheritedEventCount, 1)
  assert.throws(() => parent.fork({ kind: 'memory' }, 2), /outside the committed log/)
  assert.throws(() => parent.fork({ kind: 'memory' }, -2), /outside the committed log/)
})

test('store creates, lists, removes, and rejects duplicate ids', async () => {
  const ctx = await boot()
  const auto = ctx.records.create({ kind: 'memory' })
  assert.match(auto.id, /^record-\d+$/)
  assert.throws(() => ctx.records.create({ kind: 'memory' }, auto.id), /already exists/)

  ctx.records.create({ kind: 'memory' }, rid('named'))
  assert.deepEqual(ctx.records.list().map((record) => record.id), [auto.id, 'named'])
  assert.ok(Object.isFrozen(ctx.records.list()))

  ctx.records.remove(rid('named'))
  assert.equal(ctx.records.get(rid('named')), undefined)
  assert.deepEqual(ctx.records.list().map((record) => record.id), [auto.id])
})

test('record/append publishes every committed event', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('r12'))
  const seen: Array<[string, number]> = []
  ctx.on('record/append', (subject, event) => {
    seen.push([subject.id, event.seq])
  })
  await record.append('user/message', { content: 'a' })
  await record.append('assistant/message', { content: 'b' })

  assert.deepEqual(seen, [['r12', 0], ['r12', 1]])
})

test('empty records derive nothing and fork into an empty child', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('r13'))
  assert.deepEqual(record.deriveMessages(), [])
  const child = record.fork({ kind: 'memory' }, )
  assert.equal(child.seq, 0)
  assert.equal(child.meta.inheritedEventCount, 0)
  assert.throws(() => record.fork({ kind: 'memory' }, 1), /outside the committed log/)
})

test('derived messages are detached snapshots', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('r14'))
  await record.append('user/message', { content: 'first' })
  const before = record.deriveMessages()
  await record.append('user/message', { content: 'second' })
  assert.equal(before.length, 1)
  assert.deepEqual(before, [{ role: 'user', content: 'first' }])
  assert.ok(Object.isFrozen(before))
})


test('assistant tool calls round-trip through derivation', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('r15'))
  const callId = cid('call-1')
  await record.append('assistant/message', {
    content: '',
    toolCalls: [{ callId, name: 'read', arguments: '{"path":"a.txt"}' }],
  })

  assert.deepEqual(record.deriveMessages(), [{
    role: 'assistant',
    content: '',
    toolCalls: [{ callId, name: 'read', arguments: '{"path":"a.txt"}' }],
  }])
})

test('tool results preserve isError in derivation', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('r16'))
  const callId = cid('call-err')
  await record.append('tool/result', { callId, content: 'boom', isError: true })

  assert.deepEqual(record.deriveMessages(), [{ role: 'tool', callId, content: 'boom', isError: true }])
})

test('tool/result 与 assistant/message 的图片块派生到消息上；纯文本形状不变', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('r16b'))
  const callId = cid('call-image')
  const ref: ImageAttachmentRef = {
    id: 'a'.repeat(64),
    mediaType: 'image/png',
    size: 8,
    sha256: 'a'.repeat(64),
    width: 640,
    height: 480,
  }
  await record.append('tool/result', {
    callId,
    content: '[image screenshot]',
    blocks: [
      { type: 'text', text: '[image screenshot]' },
      { type: 'image', attachment: ref },
    ],
  })
  await record.append('assistant/message', {
    content: '看这张',
    blocks: [
      { type: 'text', text: '看这张' },
      { type: 'image', attachment: ref },
    ],
  })
  // 纯文本结果不带 blocks。
  await record.append('tool/result', { callId: cid('call-text'), content: 'ok' })

  assert.deepEqual(record.deriveMessages(), [
    {
      role: 'tool',
      callId,
      content: '[image screenshot]',
      blocks: [{ type: 'text', text: '[image screenshot]' }, { type: 'image', attachment: ref }],
    },
    {
      role: 'assistant',
      content: '看这张',
      blocks: [{ type: 'text', text: '看这张' }, { type: 'image', attachment: ref }],
    },
    { role: 'tool', callId: cid('call-text'), content: 'ok' },
  ])
  // 日志只留引用：tool/result 里没有内联 base64。
  const log = JSON.stringify(record.events())
  assert.equal(log.includes('"data":"'), false)
  assert.match(log, /a{64}/)
  // 内联图片不能绕过附件服务直接写进工具结果。
  await assert.rejects(() => record.append('tool/result', {
      callId: cid('call-inline'),
      content: 'x',
      blocks: [{ type: 'image', mediaType: 'image/png', data: 'AAAA' }],
    } as never),
    /attachment provider first/,
  )
})

test('assistant/message 可以写推理块并派生；tool/result 与 user/message 拒绝推理块', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('r-reasoning'))
  await record.append('assistant/message', {
    content: '答案',
    blocks: [
      { type: 'reasoning', text: '先想', signature: 'sig-1' },
      { type: 'reasoning', text: '再想' },
      { type: 'text', text: '答案' },
    ],
  })

  assert.deepEqual(record.deriveMessages(), [{
    role: 'assistant',
    content: '答案',
    blocks: [
      { type: 'reasoning', text: '先想', signature: 'sig-1' },
      { type: 'reasoning', text: '再想' },
      { type: 'text', text: '答案' },
    ],
  }])

  // 推理块只属于 assistant 历史：工具结果与用户消息都不是推理内容。
  await assert.rejects(() => record.append('tool/result', {
      callId: cid('call-reasoning'),
      content: 'x',
      blocks: [{ type: 'reasoning', text: 'x' }],
    }),
    /only valid on assistant\/message/,
  )
  await assert.rejects(() => record.append('user/message', {
      content: 'x',
      blocks: [{ type: 'reasoning', text: 'x' }],
    }),
    /only valid on assistant\/message/,
  )
  // 正文必须非空；给出 signature 时也必须非空。
  await assert.rejects(() => record.append('assistant/message', {
      content: '',
      blocks: [{ type: 'reasoning', text: '  ' }],
    }),
    /non-empty text/,
  )
  await assert.rejects(() => record.append('assistant/message', {
      content: '',
      blocks: [{ type: 'reasoning', text: 'x', signature: '' }],
    }),
    /signature must be a non-empty string/,
  )
})

// 让编译器仍然使用导出的 event 类型。
const eventCheck: RecordEvent | undefined = undefined
void eventCheck
const messageCheck: Message | undefined = undefined
void messageCheck

test('repairDanglingToolCalls 给未开始的调用补 TOOL_NOT_STARTED，给开始过的补 TOOL_OUTCOME_UNKNOWN', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('r17'))
  const startedCall = cid('call-started')
  const neverStarted = cid('call-never-started')
  await record.append('assistant/message', {
    content: '',
    toolCalls: [
      { callId: startedCall, name: 'write_file', arguments: '{}' },
      { callId: neverStarted, name: 'run_command', arguments: '{}' },
    ],
  })
  // startedCall 写出了 tool/call（开始落盘），随后进程中断；neverStarted 没有。
  await record.append('tool/call', { callId: startedCall, name: 'write_file' })

  const repaired = await repairDanglingToolCalls(record)
  assert.deepEqual(repaired, [
    { callId: 'call-started', toolName: 'write_file', status: 'outcome-unknown' },
    { callId: 'call-never-started', toolName: 'run_command', status: 'not-started' },
  ])

  const messages = record.deriveMessages()
  const started = messages.find(
    (message) => message.role === 'tool' && message.callId === startedCall,
  ) as { content: string; isError?: boolean } | undefined
  assert.ok(started)
  assert.equal(started.isError, true)
  assert.match(started.content, /^TOOL_OUTCOME_UNKNOWN: /)
  assert.match(started.content, /verify the side effects before retrying/)

  const notStarted = messages.find(
    (message) => message.role === 'tool' && message.callId === neverStarted,
  ) as { content: string; isError?: boolean } | undefined
  assert.ok(notStarted)
  assert.equal(notStarted.isError, true)
  assert.match(notStarted.content, /^TOOL_NOT_STARTED: /)
  assert.match(notStarted.content, /never started/)

  // 已经有结果的调用不再补；重复修复幂等。
  assert.deepEqual(await repairDanglingToolCalls(record), [])
  assert.equal(record.events().filter((event) => event.type === 'tool/result').length, 2)
})

test('fork skips auto ids that were explicitly created', async () => {
  const ctx = await boot()
  ctx.records.create({ kind: 'memory' }, rid('record-1'))
  const parent = ctx.records.create({ kind: 'memory' }, rid('parent'))
  await parent.append('user/message', { content: 'x' })

  const child = parent.fork({ kind: 'memory' }, )
  assert.notEqual(String(child.id), 'record-1')
  assert.equal(ctx.records.get(child.id), child)
  assert.equal(ctx.records.get(rid('record-1'))?.events().length, 0)
})

test('remove detaches the record: append throws and no further events are published', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('r18'))
  const seen: string[] = []
  ctx.on('record/append', (observed, event) => seen.push(`${String(observed.id)}:${event.seq}`))

  await record.append('user/message', { content: 'a' })
  ctx.records.remove(record.id)

  assert.equal(ctx.records.get(record.id), undefined)
  await assert.rejects(() => record.append('user/message', { content: 'b' }),
    /has been removed from its store/,
  )
  assert.deepEqual(seen, [`${String(record.id)}:0`])
  // 已提交日志仍可读。
  assert.deepEqual(record.deriveMessages(), [{ role: 'user', content: 'a' }])
})

test('request/header 可带本步工具名，省略时形状与旧日志一致', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('r19'))

  const withTools = await record.append('request/header', {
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

  const withoutTools = await record.append('request/header', { step: 2, provider: 'p', model: 'm' })
  assert.deepEqual(withoutTools.data, { step: 2, provider: 'p', model: 'm' })

  // 请求头只进日志，不投影进模型历史。
  assert.deepEqual(record.deriveMessages(), [])
  await ctx.fiber.dispose()
})

test('request/header 可带本步输入估算：三个字段原样往返，不投影进历史', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('r20'))

  const header = await record.append('request/header', {
    step: 1,
    provider: 'p',
    model: 'm',
    estimatedInputTokens: 42,
    contextWindow: 1_000,
    estimate: { text: 30, files: 2, tools: 8, images: 2, unknownImages: 0, total: 42 },
  })
  // 写入即深拷贝：调用方给出的数字按原样进日志。
  assert.deepEqual(header.data, {
    step: 1,
    provider: 'p',
    model: 'm',
    estimatedInputTokens: 42,
    contextWindow: 1_000,
    estimate: { text: 30, files: 2, tools: 8, images: 2, unknownImages: 0, total: 42 },
  })
  // 读出：按 seq 取到的是同一份数字。
  assert.deepEqual(record.eventAt(0)?.data, header.data)

  // 估算只进日志，不投影进模型历史。
  assert.deepEqual(record.deriveMessages(), [])
  await ctx.fiber.dispose()
})

test('assistant/attempt 记录每次真实调用：带 attempt/provider/model/outcome 与可选 usage/error/计时', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('r21'))

  // 成功的调用也有一条 attempt，带真实路由与计量。
  const completed = await record.append('assistant/attempt', {
    step: 1,
    attempt: 1,
    provider: 'deepseek',
    model: 'deepseek-chat',
    outcome: 'completed',
    usage: { inputTokens: 10, outputTokens: 3 },
  })
  assert.deepEqual(completed.data, {
    step: 1,
    attempt: 1,
    provider: 'deepseek',
    model: 'deepseek-chat',
    outcome: 'completed',
    usage: { inputTokens: 10, outputTokens: 3 },
  })

  // fallback 的下一跳记自己的真实 route 与稳定失败码文本。
  const failed = await record.append('assistant/attempt', {
    step: 1,
    attempt: 2,
    provider: 'openai',
    model: 'gpt-x',
    outcome: 'failed',
    error: 'RATE_LIMIT: 429',
    firstTokenMs: 12,
    durationMs: 140,
  })
  assert.deepEqual(failed.data, {
    step: 1,
    attempt: 2,
    provider: 'openai',
    model: 'gpt-x',
    outcome: 'failed',
    error: 'RATE_LIMIT: 429',
    firstTokenMs: 12,
    durationMs: 140,
  })

  // 没有产出任何事件的 attempt 只记 durationMs。
  const silent = await record.append('assistant/attempt', {
    step: 1,
    attempt: 3,
    provider: 'backup',
    model: 'backup-1',
    outcome: 'failed',
    error: 'PROVIDER_ERROR: down',
    durationMs: 9,
  })
  assert.deepEqual(silent.data, {
    step: 1,
    attempt: 3,
    provider: 'backup',
    model: 'backup-1',
    outcome: 'failed',
    error: 'PROVIDER_ERROR: down',
    durationMs: 9,
  })

  // attempt 只进日志，不投影进模型历史。
  assert.deepEqual(record.deriveMessages(), [])
  await ctx.fiber.dispose()
})

test('assistant/message 不带 usage：用量只属于 attempt', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, rid('r22'))

  const message = await record.append('assistant/message', { content: 'ok' })
  assert.deepEqual(message.data, { content: 'ok' })
  assert.deepEqual(record.deriveMessages(), [{ role: 'assistant', content: 'ok' }])
  await ctx.fiber.dispose()
})