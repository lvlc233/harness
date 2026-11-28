/**
 * 本文件系统 provider 的契约测试：读写、列表、路径逃逸、只读与大小上限。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { LocalFsProvider } from '../src/index.ts'

/**
 * 在临时根目录上启动 provider。
 * @param options - 只读等选项。
 * @returns context、root 与 provider。
 */
async function boot(options: { readOnly?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'harness-fs-local-'))
  const ctx = new Context()
  const provider = new LocalFsProvider(ctx, { root, ...options })
  return { ctx, root, provider }
}

test('1) 写入、读取、列表与状态', async () => {
  const { ctx, root, provider } = await boot()
  await provider.write(join(root, 'notes', 'a.txt'), new TextEncoder().encode('hello'))
  assert.equal(await readFile(join(root, 'notes', 'a.txt'), 'utf8'), 'hello')
  assert.equal(new TextDecoder().decode(await provider.read(join(root, 'notes', 'a.txt'), 100)), 'hello')
  const listed = await provider.list(join(root, 'notes'))
  assert.deepEqual(listed, [{ name: 'a.txt', directory: false }])
  const info = await provider.stat(join(root, 'notes', 'a.txt'))
  assert.equal(info.isFile, true)
  assert.equal(info.isDirectory, false)
  assert.equal(info.size, 5)
  assert.equal(typeof info.mtimeMs, 'number')
  await ctx.fiber.dispose()
})

test('2) 路径逃出根目录被拒绝', async () => {
  const { ctx, root, provider } = await boot()
  await assert.rejects(() => provider.read(join(root, '..', 'x.txt'), 10), /escapes the filesystem root/)
  await assert.rejects(
    () => provider.write(join(root, '..', 'x.txt'), new Uint8Array([1])),
    /escapes the filesystem root/,
  )
  await ctx.fiber.dispose()
})

test('3) 只读 provider 拒绝写入，读取仍可用', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-fs-local-'))
  const writerCtx = new Context()
  const writable = new LocalFsProvider(writerCtx, { root })
  await writable.write(join(root, 'a.txt'), new TextEncoder().encode('x'))
  await writerCtx.fiber.dispose()

  const readerCtx = new Context()
  const readonly = new LocalFsProvider(readerCtx, { root, readOnly: true })
  assert.equal(new TextDecoder().decode(await readonly.read(join(root, 'a.txt'), 10)), 'x')
  await assert.rejects(
    () => readonly.write(join(root, 'a.txt'), new Uint8Array([1])),
    /read-only/,
  )
  await readerCtx.fiber.dispose()
})

test('4) 读取超过上限报错', async () => {
  const { ctx, root, provider } = await boot()
  await provider.write(join(root, 'big.bin'), new Uint8Array(20))
  await assert.rejects(() => provider.read(join(root, 'big.bin'), 10), /limit is 10/)
  await ctx.fiber.dispose()
})
