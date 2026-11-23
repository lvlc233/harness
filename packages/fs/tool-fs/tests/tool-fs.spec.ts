/**
 * 文件工具的契约测试：写读、列目录、路径逃逸与缺失文件。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { mountFsTools } from '../src/index.ts'

/**
 * 在临时目录上挂载工具。
 * @returns context、cwd 与执行器。
 */
async function boot() {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-fs-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  mountFsTools(ctx, { cwd })
  const run = async (name: string, input: unknown) => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name, arguments: JSON.stringify(input) },
    ])
    return execution.results[0]!
  }
  return { ctx, cwd, run }
}

test('1) write_file 后 read_file 能读回，list_dir 能看到文件', async () => {
  const { ctx, cwd, run } = await boot()
  const wrote = await run('write_file', { path: 'notes/a.txt', content: 'hello' })
  assert.equal(wrote.isError, false)
  assert.match(wrote.content, /5 bytes to notes\/a\.txt|notes\\a\.txt/)
  assert.equal(await readFile(join(cwd, 'notes', 'a.txt'), 'utf8'), 'hello')

  const read = await run('read_file', { path: 'notes/a.txt' })
  assert.equal(read.isError, false)
  assert.equal(read.content, 'hello')

  const listed = await run('list_dir', { path: 'notes' })
  assert.equal(listed.isError, false)
  assert.equal(listed.content, 'a.txt')
  await ctx.fiber.dispose()
})

test('2) list_dir 默认列当前目录，空目录返回 (empty)', async () => {
  const { ctx, run } = await boot()
  assert.equal((await run('list_dir', {})).content, '(empty)')
  await ctx.fiber.dispose()
})

test('3) 路径逃出工作目录被拒绝', async () => {
  const { ctx, run } = await boot()
  const escaped = await run('read_file', { path: '../outside.txt' })
  assert.equal(escaped.isError, true)
  assert.match(escaped.content, /escapes the working directory/)
  await ctx.fiber.dispose()
})

test('4) 缺失文件与非法输入返回 isError', async () => {
  const { ctx, run } = await boot()
  const missing = await run('read_file', { path: 'missing.txt' })
  assert.equal(missing.isError, true)

  const bad = await run('write_file', { path: 'x.txt' })
  assert.equal(bad.isError, true)
  assert.match(bad.content, /content/)
  await ctx.fiber.dispose()
})
