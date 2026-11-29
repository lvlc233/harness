/**
 * 会话搜索的契约测试：消息、标题、大小写、正则与上限。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { searchSessions } from '../src/index.ts'

/**
 * 建一个 home 并写入两个会话。
 * @returns home 目录。
 */
async function corpus() {
  const home = await mkdtemp(join(tmpdir(), 'harness-query-'))
  const dir = join(home, 'sessions')
  await mkdir(dir)
  const header = (recordId: string, title: string) => ({
    format: 'new-harness.session',
    version: 2,
    recordId,
    meta: {},
    hidden: [],
    session: { title },
  })
  const lines = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
  await writeFile(join(dir, 'a.jsonl'), lines([
    header('a', 'Alpha'),
    { seq: 0, type: 'user/message', data: { content: 'Find the Needle' } },
    { seq: 1, type: 'assistant/message', data: { content: 'needle answer' } },
  ]), 'utf8')
  await writeFile(join(dir, 'b.jsonl'), lines([
    header('b', 'Beta Needle'),
    { seq: 0, type: 'user/message', data: { content: 'other text' } },
    { seq: 1, type: 'tool/result', data: { content: 'tool says needle' } },
  ]), 'utf8')
  return home
}

test('1) 大小写不敏感地搜索消息与标题', async () => {
  const home = await corpus()
  const hits = await searchSessions(home, 'needle')
  assert.ok(hits.some((hit) => hit.sessionId === 'a' && hit.kind === 'user'))
  assert.ok(hits.some((hit) => hit.sessionId === 'a' && hit.kind === 'assistant'))
  assert.ok(hits.some((hit) => hit.sessionId === 'b' && hit.kind === 'tool'))
  assert.ok(hits.some((hit) => hit.sessionId === 'b' && hit.kind === 'title'))
})

test('2) regex 选项按正则匹配', async () => {
  const home = await corpus()
  const hits = await searchSessions(home, '^needle', { regex: true })
  assert.ok(hits.length > 0)
  assert.ok(hits.every((hit) => /needle/i.test(hit.excerpt)))
})

test('3) 每会话与总数上限生效', async () => {
  const home = await corpus()
  const hits = await searchSessions(home, 'needle', { limit: 2, perSession: 1 })
  assert.equal(hits.length, 2)
})

test('4) 没有会话时返回空数组', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-query-empty-'))
  assert.deepEqual(await searchSessions(home, 'x'), [])
})

test('5) 空查询与非法正则抛错', async () => {
  const home = await corpus()
  await assert.rejects(() => searchSessions(home, '  '), /non-empty/)
  await assert.rejects(() => searchSessions(home, '(', { regex: true }), /Invalid regular expression/)
})
