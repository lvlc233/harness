/**
 * 校验回放的契约测试：正常双轮重建、缺 tool/result、未闭合轮（默认失败 /
 * allowOpenTail 通过）、重复 seq、旧会话降级、expect 断言、真实 JSONL 读取、
 * 快照被改动，以及 CLI 用的文本报告。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RecordEvent } from '@new-harness/record'
import { requestSnapshotHash } from '@new-harness/loop'
import type { RequestSnapshot } from '@new-harness/loop'
import { buildReplay, renderReplay, verifySession } from '../src/index.ts'

/**
 * 造一条事件；`time` 等于 seq，够断言用。
 * @param seq - 序号。
 * @param type - 事件类型。
 * @param data - 负载。
 * @returns 事件。
 */
function event(seq: number, type: string, data: unknown): RecordEvent {
  return { seq, time: seq, type, data } as unknown as RecordEvent
}

/** 这一步的模型路由；测试里所有请求都用它。 */
const ROUTE = { provider: 'deepseek', model: 'deepseek-chat' }

/**
 * 造一份快照：只带 system、工具声明与空 context，够重建请求用。
 * @param tools - 工具声明；缺省是一个 `read`。
 * @returns 快照。
 */
function snapshot(tools: readonly { name: string; description: string; parameters: Record<string, unknown> }[] = [
  { name: 'read', description: 'read a file', parameters: {} },
]): RequestSnapshot {
  return {
    system: 'sys',
    injected: [],
    tools,
    context: { sections: [], variables: {} },
  }
}

/**
 * 造一条 `request/snapshot`；hash 由同包的重建逻辑算出，保证与写入端一致。
 * @param seq - 序号。
 * @param step - 步号。
 * @param content - 快照内容。
 * @returns 事件。
 */
function snapshotEvent(seq: number, step: number, content: RequestSnapshot): RecordEvent {
  return {
    seq,
    time: seq,
    type: 'request/snapshot',
    data: { step, hash: requestSnapshotHash(content), snapshot: content },
  } as RecordEvent
}

/**
 * 正常两轮：第一轮两步（第一步一次工具调用），第二轮一步。
 * @returns 事件日志。
 */
function twoTurnSession(): RecordEvent[] {
  const shared = snapshot()
  const bare = snapshot([])
  return [
    event(0, 'turn/start', { input: 'do it' }),
    event(1, 'user/message', { content: 'do it' }),
    event(2, 'step/start', { index: 1 }),
    event(3, 'request/header', { step: 1, ...ROUTE, tools: ['read'] }),
    snapshotEvent(4, 1, shared),
    event(5, 'assistant/message', {
      content: '',
      toolCalls: [{ callId: 'c1', name: 'read', arguments: '{"path":"a.ts"}' }],
    }),
    event(6, 'tool/result', { callId: 'c1', content: 'hello' }),
    event(7, 'step/end', { index: 1, toolCalls: 1 }),
    event(8, 'step/start', { index: 2 }),
    event(9, 'request/header', { step: 2, ...ROUTE, tools: ['read'] }),
    snapshotEvent(10, 2, shared),
    event(11, 'assistant/message', { content: 'done' }),
    event(12, 'step/end', { index: 2, toolCalls: 0 }),
    event(13, 'turn/end', { steps: 2, outcome: 'completed' }),
    event(14, 'turn/start', { input: 'again' }),
    event(15, 'user/message', { content: 'again' }),
    event(16, 'step/start', { index: 1 }),
    event(17, 'request/header', { step: 1, ...ROUTE }),
    snapshotEvent(18, 1, bare),
    event(19, 'assistant/message', { content: 'ok' }),
    event(20, 'step/end', { index: 1, toolCalls: 0 }),
    event(21, 'turn/end', { steps: 1, outcome: 'completed' }),
  ]
}

test('1) 正常两轮：每步请求都重建出来，报告 ok 且 check 顺序固定', () => {
  const report = buildReplay(twoTurnSession(), { sessionId: 'demo' })
  assert.equal(report.sessionId, 'demo')
  assert.equal(report.mode, 'verify')
  assert.equal(report.ok, true)
  assert.equal(report.turns.length, 2)
  assert.equal(report.requests.length, 3)
  assert.deepEqual(report.checks.map((check) => check.id), [
    'seq/monotonic',
    'request/rebuild',
    'tool/results',
    'turn/closed',
    'events/readable',
  ])
  assert.deepEqual(report.errors, [])
  assert.deepEqual(report.degraded, [])
  assert.deepEqual(report.requests, [
    {
      turn: 1,
      step: 1,
      model: 'deepseek-chat',
      messageCount: 2,
      toolCount: 1,
      tools: ['read'],
      hasHeader: true,
    },
    {
      turn: 1,
      step: 2,
      model: 'deepseek-chat',
      messageCount: 4,
      toolCount: 1,
      tools: ['read'],
      hasHeader: true,
    },
    {
      turn: 2,
      step: 1,
      model: 'deepseek-chat',
      messageCount: 6,
      toolCount: 0,
      tools: [],
      hasHeader: true,
    },
  ])
})

test('2) assistant/message 的 toolCalls 缺 tool/result：按 callId 点名失败', () => {
  const events = twoTurnSession().filter((item) => item.seq !== 6)
  const report = buildReplay(events)
  assert.equal(report.ok, false)
  const check = report.checks.find((entry) => entry.id === 'tool/results')!
  assert.equal(check.ok, false)
  assert.match(check.detail, /call c1 \(read\) in turn 1 at seq 5/)
  assert.match(report.errors.join('\n'), /tool\/results:/)
})

test('3) 未闭合 turn：默认失败，allowOpenTail 只记 warning', () => {
  const events = twoTurnSession().filter((item) => item.seq !== 21)
  const strict = buildReplay(events)
  assert.equal(strict.ok, false)
  const closed = strict.checks.find((entry) => entry.id === 'turn/closed')!
  assert.equal(closed.ok, false)
  assert.match(closed.detail, /turn 2 \(turn\/start at seq 14\)/)
  assert.match(closed.detail, /never closed/)

  const lenient = buildReplay(events, { allowOpenTail: true })
  assert.equal(lenient.ok, true)
  const warning = lenient.checks.find((entry) => entry.id === 'turn/closed')!
  assert.equal(warning.ok, true)
  assert.match(warning.detail, /^warning: .*allowed by allowOpenTail/)
})

test('4) 重复 seq：点名重复的两条事件与类型', () => {
  const original = twoTurnSession()
  const events = [...original, original[original.length - 1]!]
  const report = buildReplay(events)
  const check = report.checks.find((entry) => entry.id === 'seq/monotonic')!
  assert.equal(check.ok, false)
  assert.match(check.detail, /duplicate seq 21 at event #22 \(type "turn\/end"\) after event #21 \(type "turn\/end"\)/)
  assert.equal(report.ok, false)
})

test('5) 旧会话没有生命周期与请求事件：不抛异常，给出可读降级', () => {
  const report = buildReplay([
    event(0, 'user/message', { content: 'hi' }),
    event(1, 'assistant/message', { content: 'hello' }),
  ])
  assert.equal(report.ok, true)
  assert.equal(report.turns.length, 1)
  assert.deepEqual(report.requests, [])
  assert.match(report.degraded.join('\n'), /no turn\/start events \(legacy session\)/)
  assert.match(report.degraded.join('\n'), /no request\/header events \(legacy session\); 0 step\(s\) recorded/)
  const rebuilt = report.checks.find((entry) => entry.id === 'request/rebuild')!
  assert.equal(rebuilt.ok, true)
  assert.match(rebuilt.detail, /legacy session/)

  const empty = buildReplay([])
  assert.equal(empty.ok, true)
  assert.deepEqual(empty.degraded, ['the log is empty; nothing to replay'])
  assert.deepEqual(empty.turns, [])

  // 有 request/header 但没有 request/snapshot（快照写入之前的会话）：同样是「旧」不是「坏」。
  const preSnapshot = buildReplay([
    event(0, 'turn/start', { input: 'hi' }),
    event(1, 'user/message', { content: 'hi' }),
    event(2, 'step/start', { index: 1 }),
    event(3, 'request/header', { step: 1, ...ROUTE }),
    event(4, 'assistant/attempt', { step: 1, outcome: 'failed', error: 'deepseek api key is missing' }),
    event(5, 'turn/end', { steps: 1, outcome: 'failed' }),
  ])
  assert.equal(preSnapshot.ok, true)
  assert.deepEqual(preSnapshot.requests, [])
  assert.match(preSnapshot.degraded.join('\n'), /1 request\/header event\(s\) but no request\/snapshot events/)
  const preCheck = preSnapshot.checks.find((entry) => entry.id === 'request/rebuild')!
  assert.equal(preCheck.ok, true)
  assert.match(preCheck.detail, /session predates request snapshots/)
})

test('6) expect 不满足记失败，满足则多出一条 ok 的 check', () => {
  const failing = buildReplay(twoTurnSession(), { expect: { turns: 3, tools: ['grep'] } })
  assert.equal(failing.ok, false)
  const check = failing.checks.find((entry) => entry.id === 'expect/match')!
  assert.equal(check.ok, false)
  assert.match(check.detail, /expected 3 turn\(s\), found 2/)
  assert.match(check.detail, /grep/)
  assert.match(check.detail, /requested: read/)

  const passing = buildReplay(twoTurnSession(), { expect: { turns: 2, tools: ['read'] } })
  assert.equal(passing.ok, true)
  assert.equal(passing.checks.length, 6)
  assert.match(passing.checks.at(-1)!.detail, /expectation matched/)
})

test('7) 快照被改动：replayRequests 的拒绝原因进报告，不抛异常', () => {
  const tampered = twoTurnSession().map((item) => item.seq === 10
    ? { ...item, data: { ...(item.data as Record<string, unknown>), hash: 'deadbeef' } } as RecordEvent
    : item)
  const report = buildReplay(tampered)
  assert.equal(report.ok, false)
  assert.deepEqual(report.requests, [])
  const check = report.checks.find((entry) => entry.id === 'request/rebuild')!
  assert.equal(check.ok, false)
  assert.match(check.detail, /replayRequests\(\) rejected the log/)
  assert.match(check.detail, /seq 10/)
  assert.match(check.detail, /hashes to/)
})

test('8) verifySession 读真实 JSONL 文件，结果与纯函数一致', async () => {
  const home = await mkdtemp(join(tmpdir(), 'session-replay-'))
  await mkdir(join(home, 'sessions'), { recursive: true })
  const events = twoTurnSession()
  const header = {
    format: 'new-harness.session',
    version: 2,
    recordId: 'replay-demo',
    meta: {},
    hidden: [],
  }
  const lines = [JSON.stringify(header), ...events.map((item) => JSON.stringify(item))]
  await writeFile(join(home, 'sessions', 'replay-demo.jsonl'), lines.join('\n') + '\n', 'utf8')

  const report = await verifySession(home, 'replay-demo')
  assert.equal(report.sessionId, 'replay-demo')
  assert.deepEqual(report, buildReplay(events, { sessionId: 'replay-demo' }))
  assert.equal(report.ok, true)
})

test('9) renderReplay 的文本报告：摘要、每步请求、checks 与 degraded', () => {
  const report = buildReplay(twoTurnSession(), { sessionId: 'demo' })
  assert.deepEqual(renderReplay(report).split('\n'), [
    'replay demo  mode=verify  ok=true  turns=2  requests=3  checks=5',
    'turn 1  input="do it"  steps=2  outcome=completed',
    '  step 1  model=deepseek-chat  messages=2  tools=1 [read]  header=yes',
    '  step 2  model=deepseek-chat  messages=4  tools=1 [read]  header=yes',
    'turn 2  input="again"  steps=1  outcome=completed',
    '  step 1  model=deepseek-chat  messages=6  tools=0  header=yes',
    'checks',
    '  ok    seq/monotonic   22 event(s), seq 0..21 strictly increasing',
    '  ok    request/rebuild 3 request(s) rebuilt from 3 request/header event(s)',
    '  ok    tool/results    1 tool call(s), each matched by a tool/result callId',
    '  ok    turn/closed     2 turn(s), all closed by turn/end',
    '  ok    events/readable 22 event(s) read as JSON objects with a type and a non-empty data payload',
    'degraded',
    '  (none)',
  ])

  const legacy = renderReplay(buildReplay([
    event(0, 'user/message', { content: 'hi' }),
    event(1, 'assistant/message', { content: 'hello' }),
  ], { sessionId: 'old' }))
  assert.match(legacy, /^replay old {2}mode=verify {2}ok=true/)
  assert.match(legacy, /turn 1 {2}input="hi"/)
  assert.match(legacy, /degraded\n {2}- no turn\/start events/)
  assert.match(legacy, /no request\/header events \(legacy session\)/)
})
