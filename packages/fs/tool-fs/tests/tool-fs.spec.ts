/**
 * 文件工具的契约测试：写读、列目录、路径逃逸与缺失文件。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { FsService } from '@new-harness/fs'
import { LocalFsProvider } from '@new-harness/fs-local'
import { FsObservationPolicy } from '@new-harness/fs-observation'
import { mountFsTools } from '../src/index.ts'

/**
 * 在临时目录上挂载工具。
 * @param readRoots - 工作区之外仍然允许读的目录；写与列举不受它影响。
 * @returns context、cwd 与执行器。
 */
async function boot(readRoots: readonly string[] = []) {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-fs-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  new LocalFsProvider(ctx, { root: cwd, ...(readRoots.length === 0 ? {} : { extraReadRoots: readRoots }) })
  new FsObservationPolicy(ctx)
  mountFsTools(ctx, { cwd, ...(readRoots.length === 0 ? {} : { readRoots }) })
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

test('5) 附件目录是只读根：read_file 按绝对路径读得到，write_file 与 list_dir 仍只在工作区内', async () => {
  const attachments = await mkdtemp(join(tmpdir(), 'harness-fs-attach-'))
  const { ctx, run } = await boot([attachments])
  const file = join(attachments, 'notes.txt')
  await writeFile(file, 'attached bytes', 'utf8')

  const read = await run('read_file', { path: file })
  assert.equal(read.isError, false)
  assert.equal(read.content, 'attached bytes')

  // 只读根只放宽读：写要留在工作区，否则附件目录就成了可写的外部位置。
  const wrote = await run('write_file', { path: join(attachments, 'new.txt'), content: 'x' })
  assert.equal(wrote.isError, true)
  assert.match(wrote.content, /escapes the working directory/)

  // 也不放宽遍历：附件目录不进目录树。
  const listed = await run('list_dir', { path: attachments })
  assert.equal(listed.isError, true)
  assert.match(listed.content, /escapes the working directory/)
  await ctx.fiber.dispose()
})

class MemoryFs extends FsService {
  readonly files = new Map<string, string>()

  async read(path: string, maxBytes: number): Promise<Uint8Array> {
    const value = this.files.get(path)
    if (value === undefined) throw new Error('missing')
    const bytes = new TextEncoder().encode(value)
    if (bytes.length > maxBytes) throw new Error('too large')
    return bytes
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    this.files.set(path, new TextDecoder().decode(data))
  }

  async list(): Promise<readonly { name: string; directory: boolean }[]> {
    return []
  }

  async stat(path: string): Promise<{ isFile: boolean; isDirectory: boolean; size: number }> {
    const value = this.files.get(path)
    return { isFile: value !== undefined, isDirectory: false, size: new TextEncoder().encode(value ?? '').length }
  }
}

test('4) 同一工具可以跑在内存 provider 上', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-fs-swap-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  const memory = new MemoryFs(ctx)
  memory.files.set(join(cwd, 'virtual.txt'), 'from memory')
  mountFsTools(ctx, { cwd })
  const execution = await ctx.tools.execute([
    { callId: 'c1', name: 'read_file', arguments: JSON.stringify({ path: 'virtual.txt' }) },
  ])
  assert.equal(execution.results[0]?.isError, false)
  assert.equal(execution.results[0]?.content, 'from memory')
  await ctx.fiber.dispose()
})
test('7) 覆盖写要求先读，读后外部修改会 stale', async () => {
  const { ctx, cwd, run } = await boot()
  await writeFile(join(cwd, 'a.txt'), 'original', 'utf8')
  const blind = await run('write_file', { path: 'a.txt', content: 'blind' })
  assert.equal(blind.isError, true)
  assert.match(blind.content, /read .* before overwriting/)

  assert.equal((await run('read_file', { path: 'a.txt' })).content, 'original')
  const written = await run('write_file', { path: 'a.txt', content: 'updated' })
  assert.equal(written.isError, false)
  assert.equal(await readFile(join(cwd, 'a.txt'), 'utf8'), 'updated')

  await writeFile(join(cwd, 'a.txt'), 'external change', 'utf8')
  const stale = await run('write_file', { path: 'a.txt', content: 'late' })
  assert.equal(stale.isError, true)
  assert.match(stale.content, /changed since it was read/)
  await ctx.fiber.dispose()
})