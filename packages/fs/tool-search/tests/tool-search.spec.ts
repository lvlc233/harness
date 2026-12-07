/**
 * 检索工具的契约测试：glob、内容搜索、忽略目录、include 过滤与非法正则。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { FsService } from '@new-harness/fs'
import type { FsEntry, FsStat } from '@new-harness/fs'
import { LocalFsProvider } from '@new-harness/fs-local'
import { mountSearchTools } from '../src/index.ts'

/**
 * 建一棵测试目录并挂载工具。
 * @returns context、cwd 与执行器。
 */
async function boot() {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-search-'))
  await mkdir(join(cwd, 'src'), { recursive: true })
  await mkdir(join(cwd, 'node_modules'), { recursive: true })
  await writeFile(join(cwd, 'src', 'a.ts'), 'const needle = 1\nexport {}\n', 'utf8')
  await writeFile(join(cwd, 'src', 'b.js'), 'console.log("other")\n', 'utf8')
  await writeFile(join(cwd, 'node_modules', 'skip.ts'), 'needle\n', 'utf8')
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  new LocalFsProvider(ctx, { root: cwd })
  mountSearchTools(ctx, { cwd })
  const run = async (name: string, input: unknown) => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name, arguments: JSON.stringify(input) },
    ])
    return execution.results[0]!
  }
  return { ctx, cwd, run }
}

test('1) find_files 按 basename glob 查找并跳过 node_modules', async () => {
  const { ctx, run } = await boot()
  const result = await run('find_files', { pattern: '*.ts' })
  assert.equal(result.isError, false)
  assert.equal(result.content, 'src/a.ts')
  await ctx.fiber.dispose()
})

test('2) find_files 支持带路径的 glob', async () => {
  const { ctx, run } = await boot()
  const result = await run('find_files', { pattern: 'src/*.js' })
  assert.equal(result.content, 'src/b.js')
  await ctx.fiber.dispose()
})

test('3) search_text 返回路径、行号与内容', async () => {
  const { ctx, run } = await boot()
  const result = await run('search_text', { pattern: 'needle' })
  assert.equal(result.isError, false)
  assert.match(result.content, /^src\/a\.ts:1: const needle = 1$/m)
  assert.doesNotMatch(result.content, /node_modules/)
  await ctx.fiber.dispose()
})

test('4) include 过滤与无匹配', async () => {
  const { ctx, run } = await boot()
  const filtered = await run('search_text', { pattern: 'needle', include: '*.js' })
  assert.equal(filtered.content, '(no matches)')
  await ctx.fiber.dispose()
})

test('5) 非法正则返回 isError', async () => {
  const { ctx, run } = await boot()
  const result = await run('search_text', { pattern: '(' })
  assert.equal(result.isError, true)
  assert.match(result.content, /invalid regular expression/)
  await ctx.fiber.dispose()
})

class MemoryFs extends FsService {
  readonly files = new Map<string, string>()

  async read(path: string): Promise<Uint8Array> {
    const value = this.files.get(path)
    if (value === undefined) throw new Error('missing')
    return new TextEncoder().encode(value)
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    this.files.set(path, new TextDecoder().decode(data))
  }

  async list(path: string): Promise<readonly FsEntry[]> {
    const prefix = path.endsWith('\\') || path.endsWith('/') ? path : path + '\\'
    return [...this.files.keys()]
      .filter((file) => file.startsWith(prefix) && !file.slice(prefix.length).includes('\\'))
      .map((file) => ({ name: file.slice(prefix.length), directory: false }))
  }

  async stat(path: string): Promise<FsStat> {
    const value = this.files.get(path)
    return { isFile: value !== undefined, isDirectory: false, size: new TextEncoder().encode(value ?? '').length }
  }
}

test('6) 同一检索工具可以跑在内存 provider 上', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-search-swap-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  const memory = new MemoryFs(ctx)
  memory.files.set(join(cwd, 'virtual.txt'), 'needle in memory')
  mountSearchTools(ctx, { cwd })
  const execution = await ctx.tools.execute([
    { callId: 'c1', name: 'search_text', arguments: JSON.stringify({ pattern: 'needle' }) },
  ])
  assert.equal(execution.results[0]?.isError, false)
  assert.match(execution.results[0]?.content ?? '', /virtual\.txt:1/)
  await ctx.fiber.dispose()
})

test('7) 深度上限与结果上限都会在输出里标记，不静默丢结果', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-search-limits-'))
  await mkdir(join(cwd, 'one', 'two'), { recursive: true })
  await writeFile(join(cwd, 'one', 'two', 'deep.ts'), 'needle\n', 'utf8')
  await writeFile(join(cwd, 'top.ts'), 'needle\n', 'utf8')
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  new LocalFsProvider(ctx, { root: cwd })
  mountSearchTools(ctx, { cwd, maxDepth: 1, maxResults: 1 })
  const run = async (name: string, input: unknown) => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name, arguments: JSON.stringify(input) },
    ])
    return execution.results[0]!
  }

  const find = await run('find_files', { pattern: '*.ts' })
  assert.match(find.content, /depth limit 1 reached/)
  const search = await run('search_text', { pattern: 'needle' })
  assert.match(search.content, /result limit 1 reached/)
  await ctx.fiber.dispose()
})