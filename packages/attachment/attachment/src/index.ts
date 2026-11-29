/**
 * 附件 seam：图片按内容寻址存储，消息与日志里只留引用。
 *
 * 这里只定义引用形状、校验与 `ctx.attachments` 的调用面；字节落在哪里由
 * provider（例如 `@new-harness/attachment-local`）决定。内联 base64 仍然可以
 * 作为兼容输入交给 `put()`，但写进 record 的只能是引用。
 *
 * 单张图片默认上限 10 MiB，只接受 png/jpeg/webp/gif；`id` 当前等于字节的
 * sha256，provider 可以把它当内容地址，也可以另选稳定标识。`put()` 会从文件头
 * 读出像素宽高写进引用（读不出时不带，不阻断写入），供
 * `estimateImageTokens()` 估算视觉 token。
 *
 * @module @new-harness/attachment
 */

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { Service } from 'cordis'
import type { Context } from 'cordis'
import { imageDimensions } from './image-size.ts'

export * from './image-size.ts'
export * from './image-tokens.ts'

/** 允许的图片 MIME 类型。 */
export const IMAGE_MEDIA_TYPES = Object.freeze([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const)

/** 允许的图片 MIME 类型。 */
export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number]

/** 默认的单张图片字节上限：10 MiB。 */
export const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024

/**
 * 一张已存储图片的引用。
 *
 * 该对象是纯 JSON，可以直接放进 record、快照与 prompt；它不含路径、URL 或
 * 字节，读取方必须通过 `ctx.attachments.read()` 换取内容。
 */
export interface ImageAttachmentRef {
  /** 稳定标识；当前实现里等于 `sha256`，可当内容地址使用。 */
  readonly id: string
  /** 图片 MIME 类型。 */
  readonly mediaType: ImageMediaType
  /** 解码后的字节数。 */
  readonly size: number
  /** 字节的 sha256 十六进制摘要。 */
  readonly sha256: string
  /** 可选的展示名；只是名字，不是路径。 */
  readonly name?: string
  /**
   * 像素宽；写入时从文件头解析，解析失败则整项缺席。
   *
   * 只用于视觉 token 估算与展示，不参与寻址；provider 读回的字节才是事实。
   */
  readonly width?: number
  /**
   * 像素高；与 {@link width} 同来源、同缺席规则。
   */
  readonly height?: number
}

/** `put()` 的输入：一张待存储的图片。 */
export interface PutImageInput {
  /** 图片 MIME 类型；必须是 {@link IMAGE_MEDIA_TYPES} 之一。 */
  readonly mediaType: string
  /** 标准 base64 编码的图片字节；不带 `data:` 前缀。 */
  readonly data: string
  /** 可选的展示名；原样保存进引用。 */
  readonly name?: string
}

/** 从存储里读出的一张图片。 */
export interface StoredImage {
  /** 该图片的 MIME 类型；与写入时的声明一致。 */
  readonly mediaType: ImageMediaType
  /** 标准 base64 编码的字节；不带 `data:` 前缀。 */
  readonly data: string
}

/** 附件失败的稳定原因。 */
export type AttachmentErrorCode =
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'INVALID_BASE64'
  | 'EMPTY_IMAGE'
  | 'TOO_LARGE'
  | 'INVALID_REF'
  | 'MISSING'
  | 'CORRUPT'

/** 附件层抛出的可分类错误；调用方按 `code` 分支，不解析错误文本。 */
export class AttachmentError extends Error {
  /** 这次失败的稳定原因。 */
  readonly code: AttachmentErrorCode

  /**
   * @param code - 这次失败的稳定原因。
   * @param message - 人类可读的说明。
   */
  constructor(code: AttachmentErrorCode, message: string) {
    super(message)
    this.name = 'AttachmentError'
    this.code = code
  }
}

/** 标准 base64：只接受标准字母表，`=` 只出现在末尾。 */
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/

/**
 * 校验并返回图片 MIME 类型。
 * @param mediaType - 调用方声明的类型。
 * @returns 类型收窄后的 MIME。
 */
function assertMediaType(mediaType: string): ImageMediaType {
  const match = IMAGE_MEDIA_TYPES.find((entry) => entry === mediaType)
  if (match === undefined) {
    throw new AttachmentError(
      'UNSUPPORTED_MEDIA_TYPE',
      `unsupported image media type "${String(mediaType)}"; expected one of ${IMAGE_MEDIA_TYPES.join(', ')}`,
    )
  }
  return match
}

/**
 * 把标准 base64 解码成字节。
 * @param data - 不带前缀的 base64 文本。
 * @returns 解码后的字节。
 */
function decodeBase64(data: string): Buffer {
  if (typeof data !== 'string' || data.length % 4 !== 0 || !BASE64_PATTERN.test(data)) {
    throw new AttachmentError('INVALID_BASE64', 'image data must be standard base64 without a data: prefix')
  }
  return Buffer.from(data, 'base64')
}

/**
 * 读取一个引用里的 sha256，并保证它可以安全地当作内容地址。
 * @param ref - 日志或调用方给出的引用。
 * @returns 64 位小写十六进制摘要。
 */
export function refSha256(ref: Pick<ImageAttachmentRef, 'sha256'>): string {
  if (typeof ref?.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(ref.sha256)) {
    throw new AttachmentError('INVALID_REF', 'image attachment reference has an invalid sha256')
  }
  return ref.sha256
}

/**
 * 一张图片在内容寻址存储里的扩展名。
 * @param mediaType - 图片 MIME 类型。
 * @returns 带点的扩展名，例如 `.png`。
 */
export function imageExtension(mediaType: string): string {
  switch (assertMediaType(mediaType)) {
    case 'image/png':
      return '.png'
    case 'image/jpeg':
      return '.jpg'
    case 'image/webp':
      return '.webp'
    case 'image/gif':
      return '.gif'
  }
}

/**
 * 图片附件服务（`ctx.attachments`）。
 *
 * 子类只负责 `store()`、`read()`、`has()` 三件存储层的事；校验、摘要与引用
 * 形状由本类统一给出，避免各 provider 的契约漂移。
 */
export abstract class AttachmentService extends Service {
  /** 本 provider 接受的单张图片字节上限。 */
  readonly maxBytes: number

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param maxBytes - 单张图片字节上限；缺省 10 MiB。
   */
  protected constructor(ctx: Context, maxBytes: number = DEFAULT_MAX_IMAGE_BYTES) {
    super(ctx, 'attachments')
    this.maxBytes = maxBytes
  }

  /**
   * 校验一张图片并交给 provider 持久化。
   *
   * 相同字节得到同一个引用；provider 可以据此去重。校验失败不写任何东西。
   * @param input - MIME、base64 字节与可选展示名。
   * @returns 已持久化的引用。
   */
  async put(input: PutImageInput): Promise<ImageAttachmentRef> {
    const mediaType = assertMediaType(input.mediaType)
    const bytes = decodeBase64(input.data)
    if (bytes.byteLength === 0) {
      throw new AttachmentError('EMPTY_IMAGE', 'image data must not be empty')
    }
    if (bytes.byteLength > this.maxBytes) {
      throw new AttachmentError(
        'TOO_LARGE',
        `image is ${bytes.byteLength} bytes; limit is ${this.maxBytes}`,
      )
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    // 尺寸只做估算与展示：解析失败就不带，不影响这次写入。
    const dimensions = imageDimensions(bytes)
    const ref: ImageAttachmentRef = Object.freeze({
      id: sha256,
      mediaType,
      size: bytes.byteLength,
      sha256,
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(dimensions === undefined ? {} : { width: dimensions.width, height: dimensions.height }),
    })
    await this.store(ref, bytes)
    return ref
  }

  /**
   * 读回一张图片，并校验引用仍能对上存储内容。
   * @param ref - 要读取的引用。
   * @returns MIME 与 base64 字节。
   */
  abstract read(ref: ImageAttachmentRef): Promise<StoredImage>

  /**
   * 判断引用对应的字节是否还在。
   * @param ref - 要检查的引用。
   * @returns 存在时为 true；引用非法或不存在时为 false。
   */
  abstract has(ref: ImageAttachmentRef): Promise<boolean>

  /**
   * 把字节写进 provider 的存储；去重与原子性由 provider 负责。
   * @param ref - 已校验的引用。
   * @param bytes - 解码后的字节。
   */
  protected abstract store(ref: ImageAttachmentRef, bytes: Uint8Array): Promise<void>
}

declare module 'cordis' {
  interface Context {
    /** 由具体 provider 提供的图片附件服务。 */
    attachments: AttachmentService
  }
}
