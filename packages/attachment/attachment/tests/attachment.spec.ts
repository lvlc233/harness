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
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_IMAGE_BYTES,
  IMAGE_MEDIA_TYPES,
  IMAGE_TOKEN_TILE_PX,
  IMAGE_TOKENS_PER_TILE,
  estimateImageTokens,
  estimateImageTokensFor,
  fileExtension,
  imageDimensions,
} from '../src/index.ts'
import type { FileAttachmentRef, ImageAttachmentRef } from '../src/index.ts'

/**
 * 造一个只含 PNG 签名与 IHDR 的字节串。
 * @param width - 像素宽。
 * @param height - 像素高。
 * @returns 33 字节的 PNG 头；CRC 留空，解析不依赖它。
 */
function pngBytes(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'latin1')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

/**
 * 造一个只含逻辑屏幕头的 GIF 字节串。
 * @param width - 像素宽。
 * @param height - 像素高。
 * @returns 13 字节的 GIF89a 头。
 */
function gifBytes(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(13)
  bytes.write('GIF89a', 0, 'latin1')
  bytes.writeUInt16LE(width, 6)
  bytes.writeUInt16LE(height, 8)
  return bytes
}

/**
 * 造一个 APP0 + SOF0 的 JPEG 字节串。
 * @param width - 像素宽。
 * @param height - 像素高。
 * @returns 33 字节的 JPEG 头。
 */
function jpegBytes(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(33)
  bytes[0] = 0xff
  bytes[1] = 0xd8
  bytes[2] = 0xff
  bytes[3] = 0xe0
  bytes.writeUInt16BE(16, 4)
  bytes[20] = 0xff
  bytes[21] = 0xc0
  bytes.writeUInt16BE(11, 22)
  bytes[24] = 8
  bytes.writeUInt16BE(height, 25)
  bytes.writeUInt16BE(width, 27)
  bytes[29] = 1
  return bytes
}

/**
 * 造一个 VP8X 的 WebP 字节串。
 * @param width - 像素宽。
 * @param height - 像素高。
 * @returns 30 字节的 WebP 头。
 */
function webpVp8xBytes(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(30)
  bytes.write('RIFF', 0, 'latin1')
  bytes.writeUInt32LE(22, 4)
  bytes.write('WEBP', 8, 'latin1')
  bytes.write('VP8X', 12, 'latin1')
  bytes.writeUInt32LE(10, 16)
  const write24 = (value: number, offset: number): void => {
    bytes[offset] = value & 0xff
    bytes[offset + 1] = (value >> 8) & 0xff
    bytes[offset + 2] = (value >> 16) & 0xff
  }
  write24(width - 1, 24)
  write24(height - 1, 27)
  return bytes
}

/**
 * 造一个 VP8L 的 WebP 字节串。
 * @param width - 像素宽。
 * @param height - 像素高。
 * @returns 25 字节的 WebP 头。
 */
function webpVp8lBytes(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(25)
  bytes.write('RIFF', 0, 'latin1')
  bytes.writeUInt32LE(17, 4)
  bytes.write('WEBP', 8, 'latin1')
  bytes.write('VP8L', 12, 'latin1')
  bytes.writeUInt32LE(5, 16)
  bytes[20] = 0x2f
  bytes.writeUInt32LE(((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14), 21)
  return bytes
}

/** 内存 provider：只记住 `put()` 交下来的引用与字节。 */
class MemoryAttachments extends AttachmentService {
  /** 已写入的引用，按写入顺序。 */
  readonly refs: ImageAttachmentRef[] = []
  /** 引用 id 到字节的映射。 */
  readonly bytes = new Map<string, Uint8Array>()
  /** 已写入的文件引用，按写入顺序。 */
  readonly fileRefs: FileAttachmentRef[] = []

  /**
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx)
  }

  /** 内存 provider 不落盘；目录只用来让引用里的路径有来源。 */
  readonly fileDirectory = '/home/attachments'

  /**
   * @param ref - 除 `path` 之外的文件身份。
   * @returns 与 `storeFile()` 同源的绝对路径。
   */
  fileLocation(ref: Omit<FileAttachmentRef, 'path'>): string {
    return `${this.fileDirectory}/${ref.sha256}${fileExtension(ref.mediaType)}`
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

  /**
   * @param ref - 已校验的文件引用。
   * @param data - 解码后的字节。
   */
  protected async storeFile(ref: FileAttachmentRef, data: Uint8Array): Promise<void> {
    this.fileRefs.push(ref)
    this.bytes.set(ref.id, data)
  }

  /**
   * @param ref - 要读取的文件引用。
   * @returns 存进去的 MIME 与字节。
   */
  async readFile(ref: FileAttachmentRef): Promise<{ mediaType: string; data: string }> {
    const data = this.bytes.get(ref.id)
    if (data === undefined) throw new Error(`missing ${ref.id}`)
    return { mediaType: ref.mediaType, data: Buffer.from(data).toString('base64') }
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

test('4) put() 从 PNG/JPEG/WebP/GIF 头解析宽高；解析失败不带尺寸也不阻断', async () => {
  const ctx = new Context()
  const provider = new MemoryAttachments(ctx)
  const cases: Array<[string, Buffer, number, number]> = [
    ['image/png', pngBytes(640, 480), 640, 480],
    ['image/jpeg', jpegBytes(320, 200), 320, 200],
    ['image/webp', webpVp8xBytes(1000, 300), 1000, 300],
    ['image/webp', webpVp8lBytes(13, 7), 13, 7],
    ['image/gif', gifBytes(64, 32), 64, 32],
  ]
  for (const [mediaType, bytes, width, height] of cases) {
    assert.deepEqual(imageDimensions(bytes), { width, height }, mediaType)
    const ref = await provider.put({ mediaType, data: bytes.toString('base64') })
    assert.equal(ref.width, width, mediaType)
    assert.equal(ref.height, height, mediaType)
    assert.equal(
      estimateImageTokens(ref),
      Math.ceil(width / IMAGE_TOKEN_TILE_PX) * Math.ceil(height / IMAGE_TOKEN_TILE_PX) * IMAGE_TOKENS_PER_TILE,
      mediaType,
    )
  }

  // 头部读不出尺寸（不是真的 PNG）：引用不带 width/height，写入照常成功。
  const raw = await provider.put({
    mediaType: 'image/png',
    data: Buffer.from('hello-image').toString('base64'),
  })
  assert.equal(raw.size, 11)
  assert.equal(raw.width, undefined)
  assert.equal(raw.height, undefined)
  assert.equal(estimateImageTokens(raw), undefined)
  await ctx.fiber.dispose()
})

test('5) estimateImageTokens 按 512×512 分块 × 85 token；无尺寸返回 undefined', () => {
  const base = {
    id: 'a'.repeat(64),
    mediaType: 'image/png' as const,
    size: 1,
    sha256: 'a'.repeat(64),
  }
  assert.equal(estimateImageTokens({ ...base, width: 512, height: 512 }), 85)
  assert.equal(estimateImageTokens({ ...base, width: 513, height: 512 }), 170)
  assert.equal(estimateImageTokens({ ...base, width: 512, height: 1024 }), 170)
  assert.equal(estimateImageTokens({ ...base, width: 1, height: 1 }), 85)
  assert.equal(estimateImageTokens({ ...base, width: 4096, height: 4096 }), 8 * 8 * 85)
  assert.equal(estimateImageTokens({}), undefined)
  assert.equal(estimateImageTokens({ ...base, width: 0, height: 512 }), undefined)
  assert.equal(estimateImageTokens({ ...base, width: 512.5, height: 512 }), undefined)
  assert.equal(estimateImageTokens({ ...base, width: 512, height: Number.NaN }), undefined)
})

test('6) putFile/readFile 往返与校验：不限图片白名单，拒绝空、坏 mediaType、缺名与超限', async () => {
  const ctx = new Context()
  const provider = new MemoryAttachments(ctx)
  const data = Buffer.from('hello-file').toString('base64')

  const ref = await provider.putFile({ mediaType: 'text/plain', data, name: 'notes.txt' })
  assert.equal(ref.mediaType, 'text/plain')
  assert.equal(ref.size, 10)
  assert.equal(ref.name, 'notes.txt')
  assert.match(ref.sha256, /^[0-9a-f]{64}$/)
  assert.equal(ref.id, ref.sha256)
  assert.equal(provider.fileRefs.length, 1)
  assert.deepEqual(await provider.readFile(ref), { mediaType: 'text/plain', data })

  // 路径随引用走：读方与下载路由只凭引用就能定位，不必自己拼。
  assert.equal(ref.path, provider.fileLocation(ref))
  assert.equal(ref.path, `${provider.fileDirectory}/${ref.sha256}.txt`)

  // 扩展名只由 mediaType 推出：读取方据此重建路径，常见类型固定映射。
  assert.equal(fileExtension('text/plain'), '.txt')
  assert.equal(fileExtension('application/pdf'), '.pdf')
  assert.equal(fileExtension('application/vnd.demo+json'), '.vnd-demo-json')

  await assert.rejects(
    () => provider.putFile({ mediaType: 'text/plain', data: '', name: 'empty.txt' }),
    (error: unknown) => error instanceof AttachmentError && error.code === 'EMPTY_FILE',
  )
  await assert.rejects(
    () => provider.putFile({ mediaType: 'plain', data, name: 'bad.txt' }),
    (error: unknown) => error instanceof AttachmentError && error.code === 'UNSUPPORTED_MEDIA_TYPE',
  )
  await assert.rejects(
    () => provider.putFile({ mediaType: 'text/plain', data, name: '  ' }),
    (error: unknown) => error instanceof AttachmentError && error.code === 'INVALID_FILE',
  )
  await assert.rejects(
    () => provider.putFile({
      mediaType: 'application/octet-stream',
      data: Buffer.alloc(DEFAULT_MAX_FILE_BYTES + 1).toString('base64'),
      name: 'big.bin',
    }),
    (error: unknown) => error instanceof AttachmentError && error.code === 'TOO_LARGE',
  )
  // 非法输入不写任何文件。
  assert.equal(provider.fileRefs.length, 1)
  await ctx.fiber.dispose()
})

test('7) provider-aware 估算：OpenAI/DeepSeek 的 low/high、Anthropic 的像素口径与未知回落', () => {
  const square = { width: 512, height: 512 }
  const wide = { width: 1024, height: 512 }

  // OpenAI 兼容：low 固定 85；high = 85 + 170 × tiles。
  assert.equal(estimateImageTokensFor('openai', square), 85 + 170)
  assert.equal(estimateImageTokensFor('openai', wide), 85 + 170 * 2)
  assert.equal(estimateImageTokensFor('openai', square, { detail: 'low' }), 85)
  assert.equal(estimateImageTokensFor('openai', wide, { detail: 'low' }), 85)
  // DeepSeek 复用 OpenAI 兼容口径；provider 身份大小写不敏感。
  assert.equal(estimateImageTokensFor('deepseek', square), 255)
  assert.equal(estimateImageTokensFor('DeepSeek', wide), 425)

  // Anthropic：ceil(width × height / 750)。
  assert.equal(estimateImageTokensFor('anthropic', { width: 750, height: 750 }), 750)
  assert.equal(estimateImageTokensFor('anthropic', { width: 100, height: 100 }), 14)

  // 未知 provider 回落到 512 分块 × 85（与 estimateImageTokens 一致）。
  assert.equal(estimateImageTokensFor('acme', square), 85)
  assert.equal(estimateImageTokensFor('acme', wide), 170)
  assert.equal(estimateImageTokensFor('acme', wide), estimateImageTokens(wide))

  // 没有可用尺寸：任何 provider 都估算不出。
  for (const provider of ['openai', 'deepseek', 'anthropic', 'acme']) {
    assert.equal(estimateImageTokensFor(provider, {}), undefined, provider)
    assert.equal(estimateImageTokensFor(provider, { width: 0, height: 512 }), undefined, provider)
    assert.equal(estimateImageTokensFor(provider, { width: 512.5, height: 512 }), undefined, provider)
  }
})
