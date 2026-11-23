/**
 * 记忆的契约测试：追加/读取、搜索、工具与非法输入。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { addMemory, loadMemory, mountMemoryTools, searchMemory } from '../src/index.ts'

test('1) 追加与读取，缺失为空', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-memory-'))
  assert.deepEqual(await loadMemory(home), [])
  await addMemory(home, 'uses pnpm', { now: () => 1, tags: ['build'] })
  await addMemory(home, 'prefers tabs', { now: () => 2 })
  const entries = await loadMemory(home)
  assert.equal(entries.length, 2)
  assert.equal(entries[0]?.text, 'uses pnpm')
  assert.deepEqual(entries[0]?.tags, ['build'])
})

test('2) 按文本与标签搜索，新的在前', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-memory-'))
  await addMemory(home, 'uses pnpm', { now: () => 1, tags: ['build'] })
  await addMemory(home, 'pnpm workspace tips', { now: () => 2 })
  const hits = await searchMemory(home, 'pnpm')
  assert.equal(hits.length, 2)
  assert.equal(hits[0]?.text, 'pnpm workspace tips')
  assert.equal((await searchMemory(home, 'build')).length, 1)
  assert.deepEqual(await searchMemory(home, '  '), [])
})

test('3) 工具添加/搜索/列表与非法输入', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-memory-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  mountMemoryTools(ctx, { home, now: () => 1 })
  const run = async (name: string, input: unknown) => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name, arguments: JSON.stringify(input) },
    ])
    return execution.results[0]!
  }
  assert.equal((await run('memory_add', { text: 'remember this', tags: ['x'] })).isError, false)
  assert.match((await run('memory_search', { query: 'remember' })).content, /remember this/)
  assert.match((await run('memory_list', {})).content, /\[x\]/)
  assert.equal((await run('memory_add', { text: '  ' })).isError, true)
  await ctx.fiber.dispose()
})
