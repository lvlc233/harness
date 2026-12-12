/**
 * 事件契约：类型集合与 record 白名单一致、事件身份、检查点锚点与工具快照读取。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { REPLACEMENT_EVENT_TYPES, RecordStore, deriveMessageEntries } from '@new-harness/record'
import type { CallId, RecordId } from '@new-harness/record'
import {
  COMPACTION_REPLACEMENT_EVENT_TYPES,
  checkpointContent,
  eventIdentity,
  hasOpenTurn,
  isCheckpointMessage,
  lastCheckpoint,
  latestHeader,
  spanTools,
} from '../src/index.ts'

const cid = (raw: string): CallId => raw as unknown as CallId

/** 在全新 context 上启动 record store。 */
async function boot(): Promise<Context> {
  const ctx = new Context()
  await ctx.use(RecordStore)
  return ctx
}

test('C23b compaction 的替换事件类型集合 === record 的 REPLACEMENT_EVENT_TYPES', () => {
  assert.deepEqual([...COMPACTION_REPLACEMENT_EVENT_TYPES], [...REPLACEMENT_EVENT_TYPES])
})

test('事件身份：turn 计数与最近 step；未闭合 turn 判定', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, 'evt-1' as RecordId)
  assert.equal(hasOpenTurn(record.events()), false)
  await record.append('turn/start', { input: 'hi' })
  await record.append('step/start', { index: 1 })
  await record.append('user/message', { content: 'hi' })
  assert.deepEqual(eventIdentity(record.events()), { turn: 1, step: 1 })
  assert.equal(hasOpenTurn(record.events()), true)
  await record.append('turn/end', { steps: 1, outcome: 'completed' })
  assert.equal(hasOpenTurn(record.events()), false)
})

test('header 路由与检查点锚点从日志读取', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, 'evt-2' as RecordId)
  await record.append('request/header', {
    step: 1,
    provider: 'p',
    model: 'm',
    estimatedInputTokens: 123,
    estimate: { text: 100, files: 0, tools: 20, images: 3, unknownImages: 0, total: 123 },
  })
  const header = latestHeader(record.events())
  assert.equal(header?.provider, 'p')
  assert.equal(header?.estimateTotal, 123)

  await record.append('compaction/checkpoint', {
    replace: { startSeq: 0, endSeq: 0, message: { role: 'user', content: checkpointContent('s') } },
    trigger: 'manual',
    turn: 1,
    step: 1,
    provider: 'p',
    model: 'm',
    historyBeforeTokens: 100,
    historyAfterTokens: 10,
  })
  const anchor = lastCheckpoint(record.events())
  assert.ok(anchor !== undefined)
  assert.equal(anchor.endSeq, 0)
  assert.equal(anchor.eventSeq, record.events().length - 1)
})

test('spanTools 只取有内容的快照，hash-only 快照被跳过', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, 'evt-3' as RecordId)
  const tools = [{ name: 'read', description: 'read', parameters: { type: 'object' } }]
  await record.append('request/snapshot', {
    step: 1,
    hash: 'a',
    snapshot: { system: 's', injected: [], tools, context: { sections: [], variables: {} } },
  } as never)
  await record.append('request/snapshot', { step: 2, hash: 'a' } as never)
  assert.deepEqual(spanTools(record.events(), 2)?.tools, tools)
  assert.equal(spanTools(record.events(), 0)?.tools?.length, 1)
})

test('检查点消息可识别：只有前缀匹配的 user 消息', () => {
  assert.equal(isCheckpointMessage({ role: 'user', content: checkpointContent('x') }), true)
  assert.equal(isCheckpointMessage({ role: 'user', content: '普通消息' }), false)
  assert.equal(isCheckpointMessage({ role: 'assistant', content: '[上下文检查点] x' }), false)
})

test('替换事件经 record 折叠后输出替换消息（prune 单事件替换）', async () => {
  const ctx = await boot()
  const record = ctx.records.create({ kind: 'memory' }, 'evt-4' as RecordId)
  await record.append('user/message', { content: 'prompt' })
  await record.append('assistant/message', {
    content: '',
    toolCalls: [{ callId: cid('c1'), name: 'read', arguments: '{}' }],
  })
  const result = await record.append('tool/result', { callId: cid('c1'), content: 'long result' })
  await record.append('compaction/prune', {
    replace: {
      startSeq: result.seq,
      endSeq: result.seq,
      message: { role: 'tool', callId: cid('c1'), content: 'output pruned' },
    },
    historyBeforeTokens: 3,
    historyAfterTokens: 2,
    turn: 1,
    step: 1,
  })
  const entries = deriveMessageEntries(record.events())
  const toolEntry = entries.find((entry) => entry.message.role === 'tool')
  assert.equal(toolEntry?.message.content, 'output pruned')
  assert.equal(toolEntry?.seq, result.seq)
})
