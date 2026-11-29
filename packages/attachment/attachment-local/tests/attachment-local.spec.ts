/**
 * attachment-local 的契约测试：put/read 往返、同字节去重、校验失败，以及
 * 重启后仅凭引用仍能 has()/read()。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { AttachmentError, DEFAULT_MAX_IMAGE_BYTES } from '@new-harness/attachment'
import { LocalAttachmentService } from '../src/index.ts'

/** 一张小 PNG 的字节（内容不重要，只要求稳定）。 */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03])

/** 在临时 home 上启动一个本地 provider。 */
async function boot(home?: string): Promise<{ ctx: Context; home: string; service: LocalAttachmentService }> {
  const directory = home ?? await mkdtemp(join(tmpdir(), 'harness-attachment-'))
  const ctx = new Context()
  const service = new LocalAttachmentService(ctx, { home: directory })
  return { ctx, home: directory, service }
}

test('1) put → read 往返，字节落成 <sha256>.png', async () => {
  const { ctx, home, service } = await boot()
  const ref = await service.put({ mediaType: 'image/png', data: PNG.toString('base64'), name: 'cat.png' })

  assert.match(ref.sha256, /^[0-9a-f]{64}$/)
  assert.equal(ref.id, ref.sha256)
  assert.equal(ref.size, PNG.byteLength)
  assert.equal(ref.name, 'cat.png')
  assert.deepEqual(await readdir(join(home, 'attachments')), [`${ref.sha256}.png`])
  assert.equal(await service.has(ref), true)
  assert.deepEqual(await service.read(ref), {
    mediaType: 'image/png',
    data: PNG.toString('base64'),
  })
  await ctx.fiber.dispose()
})

test('2) 同字节去重：同一 id，只写一个文件', async () => {
  const { ctx, home, service } = await boot()
  const first = await service.put({ mediaType: 'image/png', data: PNG.toString('base64') })
  const second = await service.put({ mediaType: 'image/png', data: PNG.toString('base64') })
  assert.equal(second.sha256, first.sha256)
  assert.equal((await readdir(join(home, 'attachments'))).length, 1)
  await ctx.fiber.dispose()
})

test('3) 非法类型、非法 base64 与超限都拒绝且不落盘', async () => {
  const { ctx, home, service } = await boot()
  await assert.rejects(
    () => service.put({ mediaType: 'text/plain', data: PNG.toString('base64') }),
    (error: unknown) => error instanceof AttachmentError && error.code === 'UNSUPPORTED_MEDIA_TYPE',
  )
  await assert.rejects(
    () => service.put({ mediaType: 'image/png', data: '***' }),
    (error: unknown) => error instanceof AttachmentError && error.code === 'INVALID_BASE64',
  )
  await assert.rejects(
    () => service.put({
      mediaType: 'image/jpeg',
      data: Buffer.alloc(DEFAULT_MAX_IMAGE_BYTES + 1).toString('base64'),
    }),
    (error: unknown) => error instanceof AttachmentError && error.code === 'TOO_LARGE',
  )
  assert.deepEqual(await readdir(join(home, 'attachments')).catch(() => []), [])
  await ctx.fiber.dispose()
})

test('4) 重启后同一 home 仍能 has()/read()', async () => {
  const first = await boot()
  const ref = await first.service.put({ mediaType: 'image/webp', data: PNG.toString('base64') })
  await first.ctx.fiber.dispose()

  const second = await boot(first.home)
  assert.equal(await second.service.has(ref), true)
  assert.deepEqual(await second.service.read(ref), {
    mediaType: 'image/webp',
    data: PNG.toString('base64'),
  })
  await second.ctx.fiber.dispose()
})

test('5) 不存在的引用：has() 为 false，read() 报 MISSING', async () => {
  const { ctx, service } = await boot()
  const missing = { id: '0'.repeat(64), mediaType: 'image/png' as const, size: 1, sha256: '0'.repeat(64) }
  assert.equal(await service.has(missing), false)
  await assert.rejects(
    () => service.read(missing),
    (error: unknown) => error instanceof AttachmentError && error.code === 'MISSING',
  )
  await ctx.fiber.dispose()
})
