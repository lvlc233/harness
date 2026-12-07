/**
 * 会话搜索的契约测试：消息/标题/工具结果、大小写、正则、上限、snippet 截断、
 * 坏行报告，以及流式扫描与逐行全量解析的直读结果一致、大生命周期行跳过、
 * 读不了的文件仍以 error 结果出现。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SESSION_FORMAT_VERSION } from '@new-harness/session-persistence-jsonl'
import { searchSessions } from '../src/index.ts'

/** 直读扫描出的一条文本。 */
interface DirectEntry {
  readonly seq: number
  readonly type: 'user' | 'assistant' | 'tool'
  readonly text: string
}

/**
 * 把会话文件逐行全部 JSON.parse 的参考直读。
 *
 * 测试用这份实现对照 `searchSessions` 的流式扫描：两条路径对同一份文件必须得到
 * 相同的标题、文本条目与坏行计数。
 * @param file - 会话 JSONL 文件。
 * @returns 标题、条目与坏行计数。
 */
async function directScan(file: string): Promise<{
  readonly title?: string
  readonly entries: readonly DirectEntry[]
  readonly skippedLines: number
}> {
  const lines = (await readFile(file, 'utf8')).split('\n')
  const entries: DirectEntry[] = []
  let title: string | undefined
  let skippedLines = 0
  for (const [index, line] of lines.entries()) {
    if (line.trim().length === 0) continue
    let event: {
      seq?: unknown
      type?: unknown
      data?: { content?: unknown }
      session?: { title?: unknown }
    }
    try {
      event = JSON.parse(line) as typeof event
    } catch {
      skippedLines += 1
      continue
    }
    if (index === 0) {
      if (typeof event.session?.title === 'string' && event.session.title.trim() !== '') title = event.session.title
      continue
    }
    if (typeof event.seq !== 'number' || typeof event.type !== 'string') continue
    if (typeof event.data?.content !== 'string') continue
    const type = event.type === 'user/message'
      ? 'user'
      : event.type === 'assistant/message'
        ? 'assistant'
        : event.type === 'tool/result' ? 'tool' : undefined
    if (type === undefined) continue
    entries.push({ seq: event.seq, type, text: event.data.content })
  }
  return {
    ...(title === undefined ? {} : { title }),
    entries,
    skippedLines,
  }
}

/**
 * 把参考直读的结果换算成查询 `needle` 的期望命中（短文本，snippet 就是原文）。
 * @param scan - 参考直读结果。
 * @param query - 查询文本。
 * @returns 期望命中。
 */
function expectedMatches(
  scan: Awaited<ReturnType<typeof directScan>>,
  query: string,
): Array<{ seq: number; type: string; snippet: string }> {
  const matches: Array<{ seq: number; type: string; snippet: string }> = []
  if (scan.title !== undefined && scan.title.toLowerCase().includes(query)) {
    matches.push({ seq: -1, type: 'title', snippet: scan.title })
  }
  for (const entry of scan.entries) {
    if (entry.text.toLowerCase().includes(query)) matches.push({ seq: entry.seq, type: entry.type, snippet: entry.text })
  }
  return matches
}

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
    version: SESSION_FORMAT_VERSION,
    recordId,
    meta: {},
    session: { title },
  })
  const lines = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
  await writeFile(join(dir, 'a.jsonl'), lines([
    header('a', 'Alpha'),
    { seq: 0, type: 'user/message', data: { content: 'Find the Needle' } },
    { seq: 1, type: 'assistant/message', data: { content: 'needle answer' } },
    { seq: 2, type: 'step/start', data: { index: 1 } },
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
    version: SESSION_FORMAT_VERSION,
    recordId: 'bad',
    meta: {},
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

test('7) 流式扫描结果与逐行全量 JSON.parse 的直读结果一致', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-query-direct-'))
  const dir = join(home, 'sessions')
  await mkdir(dir)
  const file = join(dir, 'mixed.jsonl')
  const big = 'x'.repeat(5_000)
  const rows = [
    { format: 'new-harness.session', version: SESSION_FORMAT_VERSION, recordId: 'mixed', meta: {}, session: { title: 'Mixed needle' } },
    { seq: 0, type: 'turn/start', data: { input: 'turn only needle' } },
    { seq: 1, type: 'user/message', data: { content: 'alpha needle user' } },
    { seq: 2, type: 'request/header', data: { step: 1, provider: 'p', model: 'm', content: `header needle ${big}` } },
    { seq: 3, type: 'assistant/attempt', data: { step: 1, content: `attempt needle ${big}` } },
    { seq: 4, type: 'request/snapshot', data: { content: `snapshot needle ${big}` } },
    { seq: 5, type: 'tool/result', data: { content: 'beta needle tool' } },
    { seq: 6, type: 'assistant/message', data: { content: 'gamma needle answer', toolCalls: [] } },
    { seq: 7, type: 'turn/end', data: { steps: 1, outcome: 'completed' } },
  ]
  await writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8')

  const reference = await directScan(file)
  assert.deepEqual(reference.entries.map((entry) => entry.type), ['user', 'tool', 'assistant'])
  const results = await searchSessions(home, 'needle', { limit: 100, perSession: 100 })
  assert.equal(results.length, 1)
  assert.equal(results[0]?.title, 'Mixed needle')
  assert.equal(results[0]?.skippedLines, undefined)
  assert.deepEqual(results[0]?.matches, expectedMatches(reference, 'needle'))
})

test('8) 坏行与截断行计入 skippedLines，完整生命周期大行不计', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-query-badlines-'))
  const dir = join(home, 'sessions')
  await mkdir(dir)
  const big = 'y'.repeat(5_000)
  const text = [
    JSON.stringify({ format: 'new-harness.session', version: SESSION_FORMAT_VERSION, recordId: 'lines', meta: {}, session: { title: 'Lines' } }),
    JSON.stringify({ seq: 0, type: 'turn/start', data: { input: 'ok' } }),
    '{"broken":',
    '{"seq":5,"time":1,"type":"user/message","data":{"content":"x"',
    '{"seq":6,"time":1,"type":"request/header","data":{',
    JSON.stringify({ seq: 7, type: 'request/snapshot', data: { content: big } }),
    JSON.stringify({ seq: 8, type: 'assistant/message', data: { content: 'needle answer' } }),
  ].join('\n') + '\n'
  await writeFile(join(dir, 'lines.jsonl'), text, 'utf8')
  const results = await searchSessions(home, 'needle')
  assert.equal(results.length, 1)
  assert.equal(results[0]?.skippedLines, 3)
  assert.deepEqual(results[0]?.matches, [{ seq: 8, type: 'assistant', snippet: 'needle answer' }])
})

test('9) 读不了的会话仍以 error 结果出现，不拖垮其它会话', async () => {
  const home = await corpus()
  // 用目录冒充 `broken.jsonl`：stat 成功、读内容失败。
  await mkdir(join(home, 'sessions', 'broken.jsonl'))
  const results = await searchSessions(home, 'needle')
  const broken = results.find((result) => result.sessionId === 'broken')
  assert.ok(broken, '读不了的会话必须出现，不能静默消失')
  assert.match(broken.error ?? '', /cannot read session file/)
  assert.deepEqual(broken.matches, [])
  assert.ok(results.some((result) => result.sessionId === 'a' && result.matches.length > 0))
})

test('10) 标题只认会话 header，不读旧 `<id>.meta.json` 旁路文件', async () => {
  const home = await corpus()
  await writeFile(join(home, 'sessions', 'a.meta.json'), JSON.stringify({ title: 'Renamed needle' }), 'utf8')
  assert.deepEqual(await searchSessions(home, 'renamed'), [])
  const alpha = (await searchSessions(home, 'alpha')).find((result) => result.sessionId === 'a')
  assert.equal(alpha?.title, 'Alpha')
})
