/**
 * JSONL 持久化的契约测试：写入、恢复、保留 seq/time、最新会话、尾行损坏。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import RecordStore from '@new-harness/record'
import { brandString } from '@new-harness/brand'
import type { RecordId } from '@new-harness/record'
import SessionPersistence from '../src/index.ts'

/**
 * 建一个临时 home 与挂载了 records + persistence 的 context。
 * @returns context、persistence 与 home。
 */
async function boot(existingHome?: string) {
  const home = existingHome ?? await mkdtemp(join(tmpdir(), 'harness-persist-'))
  const ctx = new Context()
  await ctx.use(RecordStore)
  const persistence = new SessionPersistence(ctx, { home })
  return { ctx, persistence, home }
}

test('1) 写入后在新的 context 里恢复，消息与 seq 一致', async () => {
  const first = await boot()
  const opened = await first.persistence.open()
  assert.equal(opened.created, true)
  opened.record.append('user/message', { content: 'hello' })
  opened.record.append('assistant/message', { content: 'hi' })
  const before = opened.record.deriveMessages()
  await first.persistence.flush()
  await first.ctx.fiber.dispose()

  const second = await boot(first.home)
  const restored = await second.persistence.open(opened.sessionId)
  assert.equal(restored.created, false)
  assert.deepEqual(restored.record.deriveMessages(), before)
  assert.equal(restored.record.seq, 2)
  assert.equal(restored.record.events()[0]?.seq, 0)
  await second.ctx.fiber.dispose()
})

test('2) latest 与 list 按修改时间排序', async () => {
  const { ctx, persistence } = await boot()
  const older = await persistence.open('older')
  older.record.append('user/message', { content: 'a' })
  await persistence.flush()
  await new Promise((resolve) => setTimeout(resolve, 5))
  const newer = await persistence.open('newer')
  newer.record.append('user/message', { content: 'b' })
  await persistence.flush()

  assert.equal(await persistence.latest(), 'newer')
  assert.deepEqual(await persistence.list(), ['newer', 'older'])
  await ctx.fiber.dispose()
})

test('3) 文件末尾的半行被忽略，前面的 event 仍可恢复', async () => {
  const first = await boot()
  const opened = await first.persistence.open('crash')
  opened.record.append('user/message', { content: 'kept' })
  await first.persistence.flush()
  await first.ctx.fiber.dispose()
  await appendFile(join(first.home, 'sessions', 'crash.jsonl'), '{"seq":1,"type":"assistant/message"', 'utf8')

  const second = await boot(first.home)
  const restored = await second.persistence.open('crash')
  assert.equal(restored.record.seq, 1)
  assert.deepEqual(restored.record.deriveMessages(), [{ role: 'user', content: 'kept' }])
  await second.ctx.fiber.dispose()
})

test('4) 写入的每行都是完整 JSON，header 带 record id', async () => {
  const { ctx, persistence, home } = await boot()
  const opened = await persistence.open('s1')
  opened.record.append('user/message', { content: 'x' })
  await persistence.flush()
  const text = await readFile(join(home, 'sessions', 's1.jsonl'), 'utf8')
  const lines = text.trim().split('\n')
  assert.equal(lines.length, 2)
  const header = JSON.parse(lines[0]!)
  assert.equal(header.format, 'new-harness.session')
  assert.equal(header.recordId, 's1')
  const event = JSON.parse(lines[1]!)
  assert.equal(event.type, 'user/message')
  assert.equal(event.data.content, 'x')
  assert.ok(brandString<RecordId>(opened.sessionId).length > 0)
  await ctx.fiber.dispose()
})
