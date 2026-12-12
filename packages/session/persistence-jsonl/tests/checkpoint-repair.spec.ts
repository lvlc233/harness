/**
 * 悬空工具调用修复的契约测试：手工构造带悬空 tool call 的 JSONL。
 *
 * `open()` 是纯读：它不补任何事件。补写发生在轮次开头（loop 的 `#turn`），这里
 * 直接调 `repairDanglingToolCalls` 验证补出来的结果；已有结果不动、重复修复不
 * 重复追加、正常会话无额外事件。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import RecordStore, { repairDanglingToolCalls } from '@new-harness/record'
import { brandString } from '@new-harness/brand'
import type { CallId } from '@new-harness/record'
import SessionPersistence, { SESSION_FORMAT_VERSION } from '../src/index.ts'
import { readSessionEvents } from '../src/index.ts'

/** 手工写一行事件时用到的形状。 */
type RawEvent = { type: string; data: Record<string, unknown> }

/**
 * 把一个会话文件写到 `<home>/sessions/<id>.jsonl`。
 * @param home - harness home。
 * @param id - 会话 id。
 * @param events - 事件列表，seq/time 自动补。
 */
async function writeSession(home: string, id: string, events: readonly RawEvent[]): Promise<void> {
  await mkdir(join(home, 'sessions'), { recursive: true })
  const header = {
    format: 'new-harness.session',
    version: SESSION_FORMAT_VERSION,
    recordId: id,
    meta: {},
    session: { createdAt: Date.now(), title: 'checkpoint fixture' },
  }
  const lines = [JSON.stringify(header)]
  events.forEach((event, seq) => {
    lines.push(JSON.stringify({ seq, time: Date.now(), ...event }))
  })
  await writeFile(join(home, 'sessions', `${id}.jsonl`), lines.join('\n') + '\n', 'utf8')
}

/**
 * 建一个临时 home。
 * @returns 目录路径。
 */
async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'harness-checkpoint-'))
}

test('1) 有 tool/call 的悬空调用：open 不写事件，轮首修复补 TOOL_OUTCOME_UNKNOWN', async () => {
  const root = await tempHome()
  await writeSession(root, 'session-cut', [
    { type: 'turn/start', data: { input: 'first' } },
    { type: 'user/message', data: { content: 'first' } },
    {
      type: 'assistant/message',
      data: { content: '', toolCalls: [{ callId: 'call-done', name: 'read_file', arguments: '{}' }] },
    },
    { type: 'tool/result', data: { callId: 'call-done', content: 'already done' } },
    { type: 'step/end', data: { index: 1, toolCalls: 1 } },
    { type: 'turn/end', data: { steps: 1, outcome: 'completed' } },
    { type: 'turn/start', data: { input: 'second' } },
    { type: 'user/message', data: { content: 'second' } },
    {
      type: 'assistant/message',
      data: { content: '', toolCalls: [{ callId: 'call-dangling', name: 'write_file', arguments: '{}' }] },
    },
    // 调用已经开始：tool/call 在中断前落盘，所以结果只能记为未知。
    { type: 'tool/call', data: { callId: 'call-dangling', name: 'write_file' } },
    { type: 'step/end', data: { index: 1, toolCalls: 1 } },
    { type: 'turn/end', data: { steps: 1, outcome: 'failed' } },
  ])

  const first = new Context()
  await first.use(RecordStore)
  const persistence = new SessionPersistence(first, { home: root })
  try {
    const opened = await persistence.open('session-cut')
    // open 是纯读：悬空调用原样留着，不补任何事件。
    assert.equal(opened.record.events().length, 12)
    await repairDanglingToolCalls(opened.record)
    const events = opened.record.events()
    assert.equal(events.length, 13)
    const repair = events[12]!
    assert.equal(repair.type, 'tool/result')
    const data = repair.data as { callId: string; content: string; isError?: boolean }
    assert.equal(data.callId, 'call-dangling')
    assert.equal(data.isError, true)
    assert.match(data.content, /^TOOL_OUTCOME_UNKNOWN:/)
    assert.match(data.content, /write_file/)
    assert.match(data.content, /verify the side effects before retrying/)

    const messages = opened.record.deriveMessages()
    const repaired = messages.at(-1)!
    assert.equal(repaired.role, 'tool')
    assert.equal((repaired as { callId: string }).callId, 'call-dangling')
    assert.equal((repaired as { isError?: boolean }).isError, true)
    // 已完成的调用保持原样，只有一条结果。
    const done = messages.filter(
      (message) => message.role === 'tool' && (message as { callId: string }).callId === 'call-done',
    )
    assert.equal(done.length, 1)
    assert.equal((done[0] as { content: string }).content, 'already done')
    // 修复是普通提交：写进去就落盘。
    await persistence.flush()
    assert.equal((await readSessionEvents(root, 'session-cut')).length, 13)
  } finally {
    await first.fiber.dispose()
  }

  // 再恢复一次并再修一次：修复幂等，不再追加第二条。
  const second = new Context()
  await second.use(RecordStore)
  const again = new SessionPersistence(second, { home: root })
  try {
    const opened = await again.open('session-cut')
    await repairDanglingToolCalls(opened.record)
    assert.equal(opened.record.events().length, 13)
    assert.equal(
      opened.record.events().filter((event) => event.type === 'tool/result').length,
      2,
    )
  } finally {
    await second.fiber.dispose()
  }
})

test('2) 正常会话恢复不追加任何事件', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-checkpoint-normal-'))
  const first = new Context()
  await first.use(RecordStore)
  const persistence = new SessionPersistence(first, { home })
  const opened = await persistence.open()
  await opened.record.append('turn/start', { input: 'hello' })
  await opened.record.append('user/message', { content: 'hello' })
  await opened.record.append('assistant/message', {
    content: '',
    toolCalls: [{ callId: brandString<CallId>('call-ok'), name: 'read_file', arguments: '{}' }],
  })
  await opened.record.append('tool/result', { callId: brandString<CallId>('call-ok'), content: 'ok' })
  await opened.record.append('step/end', { index: 1, toolCalls: 1 })
  await opened.record.append('turn/end', { steps: 1, outcome: 'completed' })
  await persistence.flush()
  const before = opened.record.events().length
  await first.fiber.dispose()

  const second = new Context()
  await second.use(RecordStore)
  const again = new SessionPersistence(second, { home })
  try {
    const restored = await again.open(opened.sessionId)
    assert.equal(restored.record.events().length, before)
    assert.equal(restored.record.events().some((event) => event.type === 'checkpoint/failed'), false)
  } finally {
    await second.fiber.dispose()
  }
})
