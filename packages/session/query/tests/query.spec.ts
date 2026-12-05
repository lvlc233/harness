/**
 * 会话搜索的契约测试：消息/标题/工具结果、大小写、正则、上限、snippet 截断
 * 与坏行报告。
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

/**
 * 把结果压成 `sessionId:type` 便于断言。
 * @param results - 搜索结果。
 * @returns 扁平列表。
 */
function flattened(results: Awaited<ReturnType<typeof searchSessions>>): string[] {
  return results.flatMap((result) => result.matches.map((match) => `${result.sessionId}:${match.type}`))
}

test('1) 大小写不敏感地搜索消息、工具结果与标题', async () => {
  const home = await corpus()
  const results = await searchSessions(home, 'needle')
  const flat = flattened(results)
  assert.ok(flat.includes('a:user'))
  assert.ok(flat.includes('a:assistant'))
  assert.ok(flat.includes('b:tool'))
  assert.ok(flat.includes('b:title'))
  // 标题命中 seq 为 -1，事件命中保留真实 seq。
  const title = results.find((result) => result.sessionId === 'b')?.matches.find((match) => match.type === 'title')
  assert.equal(title?.seq, -1)
})

test('2) regex 选项按正则匹配', async () => {
  const home = await corpus()
  const results = await searchSessions(home, '^needle', { regex: true })
  const matches = results.flatMap((result) => result.matches)
  assert.ok(matches.length > 0)
  assert.ok(matches.every((match) => /needle/i.test(match.snippet)))
})

test('3) 总数/每会话上限与 snippet 截断生效', async () => {
  const home = await corpus()
  const results = await searchSessions(home, 'needle', { limit: 2, perSession: 1, snippetLength: 40 })
  assert.equal(results.reduce((total, result) => total + result.matches.length, 0), 2)
  assert.equal(results.every((result) => result.matches.length <= 1), true)
  assert.equal(results.every((result) => result.matches.every((match) => match.snippet.length <= 40)), true)
})

test('4) 没有会话时返回空数组', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-query-empty-'))
  assert.deepEqual(await searchSessions(home, 'x'), [])
})

test('5) 空查询、非法正则与非法上限抛错', async () => {
  const home = await corpus()
  await assert.rejects(() => searchSessions(home, '  '), /non-empty/)
  await assert.rejects(() => searchSessions(home, '(', { regex: true }), /Invalid regular expression/)
  await assert.rejects(() => searchSessions(home, 'x', { limit: 0 }), /positive integer/)
})

test('6) 坏 JSONL 行跳过并在结果里报告，不影响其它命中', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-query-bad-'))
  const dir = join(home, 'sessions')
  await mkdir(dir)
  const header = {
    format: 'new-harness.session',
    version: 2,
    recordId: 'bad',
    meta: {},
    hidden: [],
    session: { title: 'Bad session' },
  }
  const text = [
    JSON.stringify(header),
    '{"seq":0,"type":"user/message","data":{"content":"needle here"}}',
    '{ not json',
    JSON.stringify({ seq: 2, type: 'assistant/message', data: { content: 'needle again' } }),
    '',
  ].join('\n')
  await writeFile(join(dir, 'bad.jsonl'), text, 'utf8')
  const results = await searchSessions(home, 'needle')
  assert.equal(results.length, 1)
  assert.equal(results[0]?.sessionId, 'bad')
  assert.equal(results[0]?.matches.length, 2)
  assert.equal(results[0]?.skippedLines, 1)
})
