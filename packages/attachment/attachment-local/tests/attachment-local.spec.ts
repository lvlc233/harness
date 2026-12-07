/**
 * attachment-local 的契约测试：put/read 往返、同字节去重、校验失败、重启后
 * 仅凭引用仍能 has()/read()，以及总量配额与未被引用的附件 GC。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { AttachmentError, DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_IMAGE_BYTES } from '@new-harness/attachment'
import { LocalAttachmentService } from '../src/index.ts'
import type { LocalAttachmentOptions } from '../src/index.ts'

/** 一张小 PNG 的字节（内容不重要，只要求稳定）。 */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03])

/** 在临时 home 上启动一个本地 provider。 */
async function boot(
  home?: string,
  options: Omit<LocalAttachmentOptions, 'home'> = {},
): Promise<{ ctx: Context; home: string; service: LocalAttachmentService }> {
  const directory = home ?? await mkdtemp(join(tmpdir(), 'harness-attachment-'))
  const ctx = new Context()
  const service = new LocalAttachmentService(ctx, { home: directory, ...options })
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

test('6) putFile → readFile 往返，字节落成 <sha256>.txt；重启后仍可读', async () => {
  const first = await boot()
  const bytes = Buffer.from('hello, harness file')
  const ref = await first.service.putFile({
    mediaType: 'text/plain',
    data: bytes.toString('base64'),
    name: 'notes.txt',
  })

  assert.match(ref.sha256, /^[0-9a-f]{64}$/)
  assert.equal(ref.id, ref.sha256)
  assert.equal(ref.size, bytes.byteLength)
  assert.equal(ref.mediaType, 'text/plain')
  assert.equal(ref.name, 'notes.txt')
  // 扩展名由 mediaType 推出，与展示名无关：读取方只凭 mediaType 就能重建路径。
  assert.deepEqual(await readdir(join(first.home, 'attachments')), [`${ref.sha256}.txt`])
  assert.deepEqual(await first.service.readFile(ref), {
    mediaType: 'text/plain',
    data: bytes.toString('base64'),
  })
  await first.ctx.fiber.dispose()

  const second = await boot(first.home)
  assert.deepEqual(await second.service.readFile(ref), {
    mediaType: 'text/plain',
    data: bytes.toString('base64'),
  })
  await second.ctx.fiber.dispose()
})

test('7) 文件校验失败不落盘：空、坏 mediaType、缺名与超限', async () => {
  const { ctx, home, service } = await boot()
  const data = Buffer.from('x').toString('base64')
  await assert.rejects(
    () => service.putFile({ mediaType: 'text/plain', data: '', name: 'empty.txt' }),
    (error: unknown) => error instanceof AttachmentError && error.code === 'EMPTY_FILE',
  )
  await assert.rejects(
    () => service.putFile({ mediaType: 'plain', data, name: 'bad.txt' }),
    (error: unknown) => error instanceof AttachmentError && error.code === 'UNSUPPORTED_MEDIA_TYPE',
  )
  await assert.rejects(
    () => service.putFile({ mediaType: 'text/plain', data, name: '' }),
    (error: unknown) => error instanceof AttachmentError && error.code === 'INVALID_FILE',
  )
  await assert.rejects(
    () => service.putFile({
      mediaType: 'application/octet-stream',
      data: Buffer.alloc(DEFAULT_MAX_FILE_BYTES + 1).toString('base64'),
      name: 'big.bin',
    }),
    (error: unknown) => error instanceof AttachmentError && error.code === 'TOO_LARGE',
  )
  assert.deepEqual(await readdir(join(home, 'attachments')).catch(() => []), [])
  await ctx.fiber.dispose()
})

test('8) 总量配额：全被引用时超限报 QUOTA_EXCEEDED，不删任何文件', async () => {
  const { ctx, home, service } = await boot(undefined, { maxTotalBytes: 20 })
  const imageBytes = Buffer.from('1234567890')
  const fileBytes = Buffer.from('abcdefghij')
  const first = await service.put({ mediaType: 'image/png', data: imageBytes.toString('base64') })
  const second = await service.putFile({
    mediaType: 'text/plain',
    data: fileBytes.toString('base64'),
    name: 'exact.txt',
  })
  await mkdir(join(home, 'sessions'), { recursive: true })
  await writeFile(
    join(home, 'sessions', 's1.jsonl'),
    JSON.stringify({
      events: [
        { type: 'user/message', data: { blocks: [{ type: 'image', attachment: first }] } },
        { type: 'user/message', data: { blocks: [{ type: 'file', attachment: second }] } },
      ],
    }),
    'utf8',
  )
  assert.equal(await service.totalBytes(), 20)

  // 同字节重复写入不额外占地。
  await service.put({ mediaType: 'image/png', data: imageBytes.toString('base64') })

  // 已经占满，再写 11 字节会超限。受控回收删不掉任何东西（两份都被引用），
  // 所以稳定报 QUOTA_EXCEEDED，且已有文件不受影响。
  await assert.rejects(
    () => service.putFile({
      mediaType: 'text/plain',
      data: Buffer.from('12345678901').toString('base64'),
      name: 'overflow.txt',
    }),
    (error: unknown) => error instanceof AttachmentError && error.code === 'QUOTA_EXCEEDED',
  )
  await assert.rejects(
    () => service.put({ mediaType: 'image/png', data: Buffer.from('12345678901').toString('base64') }),
    (error: unknown) => error instanceof AttachmentError && error.code === 'QUOTA_EXCEEDED',
  )
  assert.equal(await service.has(first), true)
  assert.equal((await readdir(join(home, 'attachments'))).length, 2)
  assert.equal(await service.totalBytes(), 20)
  assert.deepEqual(await service.readFile(second), {
    mediaType: 'text/plain',
    data: fileBytes.toString('base64'),
  })
  await ctx.fiber.dispose()
})

test('9) gc 只删未被会话日志引用的附件；引用仍保留，日志消失后一并清理', async () => {
  const { ctx, home, service } = await boot()
  const keptImage = await service.put({
    mediaType: 'image/png',
    data: Buffer.from('kept-image').toString('base64'),
  })
  const keptFile = await service.putFile({
    mediaType: 'text/plain',
    data: Buffer.from('kept-file').toString('base64'),
    name: 'kept.txt',
  })
  const orphan = await service.put({
    mediaType: 'image/png',
    data: Buffer.from('orphan-image').toString('base64'),
  })

  // 会话日志只提到被引用附件的 sha/id；孤儿附件不出现。
  await mkdir(join(home, 'sessions'), { recursive: true })
  await writeFile(
    join(home, 'sessions', 's1.jsonl'),
    JSON.stringify({
      events: [
        { type: 'user/message', data: { blocks: [{ type: 'image', attachment: keptImage }] } },
        { type: 'user/message', data: { blocks: [{ type: 'file', attachment: keptFile }] } },
      ],
    }),
    'utf8',
  )

  assert.deepEqual(await service.gc(), {
    removed: 1,
    bytes: Buffer.byteLength('orphan-image'),
  })
  const names = await readdir(join(home, 'attachments'))
  assert.ok(names.includes(`${keptImage.sha256}.png`))
  assert.ok(names.includes(`${keptFile.sha256}.txt`))
  assert.equal(names.includes(`${orphan.sha256}.png`), false)
  // 保留的附件仍可读，删除只发生在未被引用的文件上。
  assert.deepEqual(await service.read(keptImage), {
    mediaType: 'image/png',
    data: Buffer.from('kept-image').toString('base64'),
  })
  // 再跑一次是幂等的。
  assert.deepEqual(await service.gc(), { removed: 0, bytes: 0 })

  // 日志没了，全部附件都成了未被引用的字节。
  await rm(join(home, 'sessions'), { recursive: true, force: true })
  assert.deepEqual(await service.gc(), {
    removed: 2,
    bytes: Buffer.byteLength('kept-image') + Buffer.byteLength('kept-file'),
  })
  assert.deepEqual(await readdir(join(home, 'attachments')), [])
  await ctx.fiber.dispose()
})

test('10) 配额超限先自动清理未被引用的附件；清理后仍不够才报 QUOTA_EXCEEDED', async () => {
  const { ctx, home, service } = await boot(undefined, { maxTotalBytes: 30 })
  const kept = await service.putFile({
    mediaType: 'text/plain',
    data: Buffer.from('0123456789').toString('base64'),
    name: 'kept.txt',
  })
  const orphan = await service.put({
    mediaType: 'image/png',
    data: Buffer.from('abcdefghij').toString('base64'),
  })
  await mkdir(join(home, 'sessions'), { recursive: true })
  const writeLog = async (refs: readonly unknown[]): Promise<void> => {
    await writeFile(
      join(home, 'sessions', 's1.jsonl'),
      JSON.stringify({
        events: refs.map((attachment) => ({
          type: 'user/message',
          data: { blocks: [{ type: 'image', attachment }] },
        })),
      }),
      'utf8',
    )
  }
  await writeLog([kept])

  // 写入过程中的临时文件（点开头）不参与配额统计，也不被自动清理删除。
  const temporary = join(home, 'attachments', '.pending.1234.tmp')
  await writeFile(temporary, 'temp-bytes')

  // 20 字节已用，再写 15 字节会超 30；自动 GC 删掉未被引用的 orphan 后放得下。
  const fresh = await service.putFile({
    mediaType: 'text/plain',
    data: Buffer.from('0123456789abcde').toString('base64'),
    name: 'fresh.txt',
  })
  const names = await readdir(join(home, 'attachments'))
  assert.equal(names.includes(`${orphan.sha256}.png`), false, '未被引用的附件应被自动清理')
  assert.ok(names.includes(`${kept.sha256}.txt`), '被引用的附件必须保留')
  assert.ok(names.includes('.pending.1234.tmp'), '临时文件不能被自动清理删除')
  assert.deepEqual(await service.readFile(fresh), {
    mediaType: 'text/plain',
    data: Buffer.from('0123456789abcde').toString('base64'),
  })
  assert.equal(await service.totalBytes(), 25)

  // 现在两份都被日志引用：再写 6 字节放不下，GC 无可回收，稳定报错。
  await writeLog([kept, fresh])
  await assert.rejects(
    () => service.put({ mediaType: 'image/png', data: Buffer.from('123456').toString('base64') }),
    (error: unknown) => error instanceof AttachmentError && error.code === 'QUOTA_EXCEEDED',
  )
  // `has()` 只接受图片引用；文件引用用 readFile() 或目录列表确认。
  const remaining = await readdir(join(home, 'attachments'))
  assert.ok(remaining.includes(`${fresh.sha256}.txt`), '被引用的文件必须保留')
  assert.ok(remaining.includes(`${kept.sha256}.txt`))
  assert.deepEqual(await service.readFile(fresh), {
    mediaType: 'text/plain',
    data: Buffer.from('0123456789abcde').toString('base64'),
  })
  await ctx.fiber.dispose()
})

test('11) 启动默认不 GC；显式 gcOnStart 才清理未被引用的附件', async () => {
  const shaOf = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
  const keptBytes = Buffer.from('kept-at-startup')
  const orphanBytes = Buffer.from('orphan-at-startup')

  // 默认：不自动删除任何文件。
  const home = await mkdtemp(join(tmpdir(), 'harness-attachment-startup-'))
  await mkdir(join(home, 'attachments'), { recursive: true })
  await writeFile(join(home, 'attachments', `${shaOf(orphanBytes)}.png`), orphanBytes)
  const off = await boot(home)
  await off.service.put({ mediaType: 'image/png', data: PNG.toString('base64') })
  const offNames = await readdir(join(home, 'attachments'))
  assert.ok(offNames.includes(`${shaOf(orphanBytes)}.png`), '默认不应删除未被引用的附件')
  await off.ctx.fiber.dispose()

  // 显式开启：引用保留、孤儿删除，启动后写入的新文件不被误删。
  const explicitHome = await mkdtemp(join(tmpdir(), 'harness-attachment-startup-on-'))
  await mkdir(join(explicitHome, 'attachments'), { recursive: true })
  await mkdir(join(explicitHome, 'sessions'), { recursive: true })
  await writeFile(join(explicitHome, 'attachments', `${shaOf(keptBytes)}.png`), keptBytes)
  await writeFile(join(explicitHome, 'attachments', `${shaOf(orphanBytes)}.png`), orphanBytes)
  await writeFile(
    join(explicitHome, 'sessions', 's1.jsonl'),
    JSON.stringify({
      events: [{
        type: 'user/message',
        data: { blocks: [{ type: 'image', attachment: { id: shaOf(keptBytes) } }] },
      }],
    }),
    'utf8',
  )
  const on = await boot(explicitHome, { gcOnStart: true })
  const fresh = await on.service.put({ mediaType: 'image/png', data: PNG.toString('base64') })
  const names = await readdir(join(explicitHome, 'attachments'))
  assert.ok(names.includes(`${shaOf(keptBytes)}.png`), '被引用的附件必须保留')
  assert.equal(names.includes(`${shaOf(orphanBytes)}.png`), false, '显式 GC 应清理未被引用的附件')
  assert.ok(names.includes(`${fresh.sha256}.png`), '启动后写入的文件不能被清理误删')
  await on.ctx.fiber.dispose()
})
