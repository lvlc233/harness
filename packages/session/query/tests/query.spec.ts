/**
 * 会话搜索的契约测试：消息/标题/工具结果、大小写、正则、上限、snippet 截断、
 * 坏行报告，以及按 home 的内存索引（复用、mtime/size 失效、坏文件、结果一致）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearSessionIndex, searchSessions, sessionIndexStats } from '../src/index.ts'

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

/**
 * 把结果压成可比较的形状（命中对象是冻结的，直接 deepEqual 也行，这里只去掉
 * updatedAt，避免 mtime 抖动影响断言）。
 * @param results - 搜索结果。
 * @returns 可比较的结果。
 */
function withoutUpdatedAt(results: Awaited<ReturnType<typeof searchSessions>>): unknown {
  return results.map((result) => ({
    sessionId: result.sessionId,
    ...(result.title === undefined ? {} : { title: result.title }),
    matches: result.matches,
    ...(result.skippedLines === undefined ? {} : { skippedLines: result.skippedLines }),
    ...(result.error === undefined ? {} : { error: result.error }),
  }))
}

test('7) 索引复用：第二次搜索不重新解析文件，结果与首次构建一致', async () => {
  const home = await corpus()
  clearSessionIndex(home)
  const first = await searchSessions(home, 'needle')
  const built = sessionIndexStats(home)
  assert.equal(built.sessions, 2, '两个会话都进了索引')
  assert.equal(built.parses, 2, '首次查询解析两个文件')
  assert.equal(built.reuses, 0)

  const second = await searchSessions(home, 'needle')
  const reused = sessionIndexStats(home)
  assert.equal(reused.parses, 2, '文件没变就不该再解析')
  assert.equal(reused.reuses, 2, '两个会话都命中了缓存')
  assert.deepEqual(withoutUpdatedAt(second), withoutUpdatedAt(first))

  // 无索引的首次构建与缓存命中在多组查询参数下结果一致。
  for (const options of [{ limit: 1 }, { perSession: 1, regex: true }, { snippetLength: 40 }]) {
    const cachedRun = await searchSessions(home, 'needle', options)
    clearSessionIndex(home)
    const freshRun = await searchSessions(home, 'needle', options)
    assert.deepEqual(withoutUpdatedAt(cachedRun), withoutUpdatedAt(freshRun), JSON.stringify(options))
  }
})

test('8) 失效：追加内容只重新解析被改的那个文件', async () => {
  const home = await corpus()
  clearSessionIndex(home)
  await searchSessions(home, 'needle')
  assert.equal(sessionIndexStats(home).parses, 2)

  await appendFile(
    join(home, 'sessions', 'a.jsonl'),
    `${JSON.stringify({ seq: 2, type: 'tool/result', data: { content: 'fresh needle from tool' } })}\n`,
    'utf8',
  )
  const after = await searchSessions(home, 'fresh')
  const stats = sessionIndexStats(home)
  assert.equal(stats.parses, 3, '只有 a.jsonl 被重新解析')
  assert.equal(stats.reuses, 1, '没变的 b.jsonl 复用缓存')
  assert.deepEqual(after.map((result) => result.sessionId), ['a'])
  assert.match(after[0]!.matches[0]!.snippet, /fresh needle/)
})

test('9) 旧 `<id>.meta.json` 旁路标题不再参与搜索：只认会话 header', async () => {
  const home = await corpus()
  clearSessionIndex(home)
  const before = await searchSessions(home, 'renamed')
  assert.deepEqual(before, [])
  await writeFile(join(home, 'sessions', 'a.meta.json'), JSON.stringify({ title: 'Renamed needle' }), 'utf8')
  const after = await searchSessions(home, 'renamed')
  assert.deepEqual(after, [], '旧旁路标题不读、也不回退')
  assert.equal(sessionIndexStats(home).parses, 2, '旁路文件不参与失效键')
  // header 标题仍然生效。
  const alpha = (await searchSessions(home, 'alpha')).find((result) => result.sessionId === 'a')
  assert.equal(alpha?.title, 'Alpha')
})

test('10) 坏文件仍报告 error，且不拖垮其它会话', async () => {
  const home = await corpus()
  clearSessionIndex(home)
  // 用目录冒充 `broken.jsonl`：stat 成功、readFile 失败（EISDIR/EPERM）。
  await mkdir(join(home, 'sessions', 'broken.jsonl'))
  const results = await searchSessions(home, 'needle')
  const broken = results.find((result) => result.sessionId === 'broken')
  assert.ok(broken, '读不了的会话必须出现，不能静默消失')
  assert.match(broken.error ?? '', /cannot read session file/)
  assert.deepEqual(broken.matches, [])
  assert.ok(results.some((result) => result.sessionId === 'a' && result.matches.length > 0))
  // 再次搜索复用坏文件记录，不重复读。
  const statsBefore = sessionIndexStats(home)
  await searchSessions(home, 'needle')
  assert.equal(sessionIndexStats(home).parses, statsBefore.parses)
})

test('11) 删除的会话从索引里移除', async () => {
  const home = await corpus()
  await writeFile(join(home, 'sessions', 'c.jsonl'), `${JSON.stringify({
    format: 'new-harness.session',
    version: 2,
    recordId: 'c',
    meta: {},
    hidden: [],
    session: { title: 'Gamma' },
  })}\n${JSON.stringify({ seq: 0, type: 'user/message', data: { content: 'needle in c' } })}\n`, 'utf8')
  clearSessionIndex(home)
  await searchSessions(home, 'needle')
  assert.equal(sessionIndexStats(home).sessions, 3)
  await unlink(join(home, 'sessions', 'c.jsonl'))
  const after = await searchSessions(home, 'needle')
  assert.equal(sessionIndexStats(home).sessions, 2)
  assert.equal(after.some((result) => result.sessionId === 'c'), false)
})
