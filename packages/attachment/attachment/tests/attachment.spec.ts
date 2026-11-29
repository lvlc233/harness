/**
 * 附件 seam 的契约测试：服务注册名、provider 随 context 释放，以及 put() 的
 * 校验与引用形状。真实落盘行为属于 attachment-local 包。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import {
  AttachmentError,
  AttachmentService,
  DEFAULT_MAX_IMAGE_BYTES,
  IMAGE_MEDIA_TYPES,
} from '../src/index.ts'
import type { ImageAttachmentRef } from '../src/index.ts'

/** 内存 provider：只记住 `put()` 交下来的引用与字节。 */
class MemoryAttachments extends AttachmentService {
  /** 已写入的引用，按写入顺序。 */
  readonly refs: ImageAttachmentRef[] = []
  /** 引用 id 到字节的映射。 */
  readonly bytes = new Map<string, Uint8Array>()

  /**
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx)
  }

  /**
   * @param ref - 已校验的引用。
   * @param data - 解码后的字节。
   */
  protected async store(ref: ImageAttachmentRef, data: Uint8Array): Promise<void> {
    this.refs.push(ref)
    this.bytes.set(ref.id, data)
  }

  /**
   * @param ref - 要读取的引用。
   * @returns 存进去的字节。
   */
  async read(ref: ImageAttachmentRef): Promise<{ mediaType: 'image/png'; data: string }> {
    const data = this.bytes.get(ref.id)
    if (data === undefined) throw new Error(`missing ${ref.id}`)
    return { mediaType: 'image/png', data: Buffer.from(data).toString('base64') }
  }

  /**
   * @param ref - 要检查的引用。
   * @returns 是否写过该引用。
   */
  async has(ref: ImageAttachmentRef): Promise<boolean> {
    return this.bytes.has(ref.id)
  }
}

test('1) provider 以 attachments 名注册到 ctx，释放后卸载', async () => {
  const ctx = new Context()
  const provider = new MemoryAttachments(ctx)
  assert.equal(provider instanceof Service, true)
  assert.equal(ctx.attachments instanceof AttachmentService, true)
  assert.equal(ctx.get('attachments') instanceof AttachmentService, true)
  assert.equal(ctx.get('attachments')?.maxBytes, DEFAULT_MAX_IMAGE_BYTES)
  await ctx.fiber.dispose()
  assert.equal(ctx.get('attachments'), undefined)
})

test('2) put() 校验类型与字节，返回内容地址引用并去重', async () => {
  const ctx = new Context()
  const provider = new MemoryAttachments(ctx)
  const data = Buffer.from('hello-image').toString('base64')

  const first = await provider.put({ mediaType: 'image/png', data, name: 'cat.png' })
  assert.equal(first.mediaType, 'image/png')
  assert.equal(first.size, 11)
  assert.equal(first.id, first.sha256)
  assert.match(first.sha256, /^[0-9a-f]{64}$/)
  assert.equal(first.name, 'cat.png')

  const second = await provider.put({ mediaType: 'image/png', data })
  assert.equal(second.sha256, first.sha256)
  assert.equal(provider.refs.length, 2, 'provider 收到两次 store，是否去重由 provider 决定')

  await assert.rejects(
    () => provider.put({ mediaType: 'image/svg+xml', data }),
    (error: unknown) => error instanceof AttachmentError && error.code === 'UNSUPPORTED_MEDIA_TYPE',
  )
  await assert.rejects(
    () => provider.put({ mediaType: 'image/png', data: 'not base64!' }),
    (error: unknown) => error instanceof AttachmentError && error.code === 'INVALID_BASE64',
  )
  await assert.rejects(
    () => provider.put({ mediaType: 'image/png', data: '' }),
    (error: unknown) => error instanceof AttachmentError && error.code === 'EMPTY_IMAGE',
  )
  await ctx.fiber.dispose()
})

test('3) 支持的媒体类型与上限', async () => {
  const ctx = new Context()
  const provider = new MemoryAttachments(ctx)
  assert.deepEqual(IMAGE_MEDIA_TYPES, ['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
  const tooBig = Buffer.alloc(DEFAULT_MAX_IMAGE_BYTES + 1).toString('base64')
  await assert.rejects(
    () => provider.put({ mediaType: 'image/jpeg', data: tooBig }),
    (error: unknown) => error instanceof AttachmentError && error.code === 'TOO_LARGE',
  )
  await ctx.fiber.dispose()
})
