/**
 * 会话工具的契约测试：搜索、列表、无匹配与参数校验。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { SESSION_FORMAT_VERSION } from '@new-harness/session-persistence-jsonl'
import { mountSessionTools } from '../src/index.ts'

/**
 * 建一个带已保存会话的 home 并挂载工具。
 * @returns context 与执行器。
 */
async function boot() {
  const home = await mkdtemp(join(tmpdir(), 'harness-tool-session-'))
  await mkdir(join(home, 'sessions'), { recursive: true })
  const events = [
    { seq: 0, time: 1000, type: 'user/message', data: { content: 'discuss alpha topic' } },
    { seq: 1, time: 2000, type: 'assistant/message', data: { content: 'answer about alpha' } },
  ]
  const header = {
    format: 'new-harness.session',
    version: SESSION_FORMAT_VERSION,
    recordId: 's1',
    meta: {},
    session: { title: 'Alpha session' },
  }
  await writeFile(
    join(home, 'sessions', 's1.jsonl'),
    [header, ...events].map((line) => JSON.stringify(line)).join('\n') + '\n',
    'utf8',
  )
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  mountSessionTools(ctx, { home })
  const run = async (name: string, input: unknown) => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name, arguments: JSON.stringify(input) },
    ])
    return execution.results[0]!
  }
  return { ctx, run }
}

test('1) 搜索命中带会话 id 与片段', async () => {
  const { ctx, run } = await boot()
  const result = await run('session_search', { query: 'alpha' })
  assert.equal(result.isError, false)
  assert.match(result.content, /s1/)
  assert.match(result.content, /alpha/)
  await ctx.fiber.dispose()
})

test('2) 列表显示标题，无匹配返回提示', async () => {
  const { ctx, run } = await boot()
  const list = await run('session_list', {})
  assert.match(list.content, /Alpha session/)
  const none = await run('session_search', { query: 'zzz' })
  assert.equal(none.content, '(no matching sessions)')
  assert.equal((await run('session_search', { query: '  ' })).isError, true)
  await ctx.fiber.dispose()
})
