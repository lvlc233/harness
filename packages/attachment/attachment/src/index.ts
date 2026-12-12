/**
 * 附件 seam：图片与文件都按内容寻址存储，消息与日志里只留引用。
 *
 * 这里只定义引用形状、校验与 `ctx.attachments` 的调用面；字节落在哪里由
 * provider（例如 `@new-harness/attachment-local`）决定。内联 base64 仍然可以
 * 作为兼容输入交给 `put()`／`putFile()`，但写进 record 的只能是引用。
 *
 * 图片走 `put()`/`read()`：单张默认上限 10 MiB，只接受 png/jpeg/webp/gif，
 * `put()` 会从文件头读出像素宽高写进引用（读不出时不带，不阻断写入），供
 * `estimateImageTokens()` 估算视觉 token。
 *
 * 文件走 `putFile()`/`readFile()`：不限图片白名单，只要求 mediaType 形如
 * `type/subtype`、非空且单次不超过 25 MiB；存储名固定为 `<sha256><ext>`，
 * 扩展名由 mediaType 推出。`id` 当前等于字节的 sha256，provider 可以把它当
 * 内容地址，也可以另选稳定标识。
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

/** 默认的单文件字节上限：25 MiB。 */
export const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024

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

/**
 * 一份已存储非图片文件的引用。
 *
 * 与 {@link ImageAttachmentRef} 一样是纯 JSON、不含字节与路径；`name` 是必需
 * 的展示名（文件 chip 与下载文件名都用它），不参与寻址。
 */
export interface FileAttachmentRef {
  /** 稳定标识；当前实现里等于 `sha256`，可当内容地址使用。 */
  readonly id: string
  /** 文件 MIME 类型，形如 `type/subtype`；不限图片白名单。 */
  readonly mediaType: string
  /** 解码后的字节数。 */
  readonly size: number
  /** 字节的 sha256 十六进制摘要。 */
  readonly sha256: string
  /** 展示名；只是名字，不是路径。 */
  readonly name: string
  /**
   * 字节的绝对位置。
   *
   * 文件不是图片：模型看不到内容，只能拿到这个地址再由工具去读。所以地址必须
   * 跟着引用走——请求占位与历史重放都只凭引用就能得到同一个字符串。
   */
  readonly path: string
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

/** `putFile()` 的输入：一份待存储的非图片文件。 */
export interface PutFileInput {
  /** 文件 MIME 类型；必须是形如 `type/subtype` 的非空字符串。 */
  readonly mediaType: string
  /** 标准 base64 编码的文件字节；不带 `data:` 前缀。 */
  readonly data: string
  /** 展示名；写进引用，也决定下载时的文件名。 */
  readonly name: string
}

/** 从存储里读出的一张图片。 */
export interface StoredImage {
  /** 该图片的 MIME 类型；与写入时的声明一致。 */
  readonly mediaType: ImageMediaType
  /** 标准 base64 编码的字节；不带 `data:` 前缀。 */
  readonly data: string
}

/** 从存储里读出的一份文件。 */
export interface StoredFile {
  /** 该文件的 MIME 类型；与写入时的声明一致。 */
  readonly mediaType: string
  /** 标准 base64 编码的字节；不带 `data:` 前缀。 */
  readonly data: string
}

/** 附件失败的稳定原因。 */
export type AttachmentErrorCode =
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'INVALID_BASE64'
  | 'EMPTY_IMAGE'
  | 'EMPTY_FILE'
  | 'INVALID_FILE'
  | 'TOO_LARGE'
  | 'QUOTA_EXCEEDED'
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

/** MIME 形状：`type/subtype`，只允许 token 字符；不校验具体类型是否知名。 */
const MEDIA_TYPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/

/** 常见文件类型到扩展名的固定映射；未命中的按 subtype 归一出稳定扩展名。 */
const FILE_EXTENSIONS: Readonly<Record<string, string>> = Object.freeze({
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'text/html': 'html',
  'text/css': 'css',
  'text/xml': 'xml',
  'text/yaml': 'yaml',
  'application/json': 'json',
  'application/xml': 'xml',
  'application/yaml': 'yaml',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/gzip': 'gz',
  'application/x-tar': 'tar',
  'application/javascript': 'js',
  'application/octet-stream': 'bin',
})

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
 * 校验并归一非图片文件的 MIME 类型（小写）。
 * @param mediaType - 调用方声明的类型。
 * @returns 归一后的 `type/subtype`。
 */
function assertFileMediaType(mediaType: string): string {
  if (typeof mediaType !== 'string' || !MEDIA_TYPE_PATTERN.test(mediaType)) {
    throw new AttachmentError(
      'UNSUPPORTED_MEDIA_TYPE',
      `invalid file media type "${String(mediaType)}"; expected a "type/subtype" media type`,
    )
  }
  return mediaType.toLowerCase()
}

/**
 * 把标准 base64 解码成字节。
 * @param data - 不带前缀的 base64 文本。
 * @returns 解码后的字节。
 */
function decodeBase64(data: string): Buffer {
  if (typeof data !== 'string' || data.length % 4 !== 0 || !BASE64_PATTERN.test(data)) {
    throw new AttachmentError(
      'INVALID_BASE64',
      'attachment data must be standard base64 without a data: prefix',
    )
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
    throw new AttachmentError('INVALID_REF', 'attachment reference has an invalid sha256')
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
 * 一份文件在内容寻址存储里的扩展名。
 *
 * 常见类型走固定映射；其余按 subtype 归一出稳定扩展名（只留小写字母数字，
 * 连字符连接，最长 24 字符），这样同一 mediaType 始终落到同一个路径。扩展名
 * 只来自 mediaType，不由 name 决定：读取方只凭 `mediaType` 就能重建路径。
 * @param mediaType - 文件 MIME 类型。
 * @returns 带点的扩展名，例如 `.txt`。
 */
export function fileExtension(mediaType: string): string {
  const normalized = assertFileMediaType(mediaType)
  const known = FILE_EXTENSIONS[normalized]
  if (known !== undefined) return `.${known}`
  const subtype = normalized.slice(normalized.indexOf('/') + 1)
  const safe = subtype
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return `.${safe === '' ? 'bin' : safe}`
}

/**
 * 附件服务（`ctx.attachments`）。
 *
 * 子类负责 `store()`、`read()`、`has()` 与 `storeFile()`、`readFile()` 这些
 * 存储层的事；校验、摘要与引用形状由本类统一给出，避免各 provider 的契约
 * 漂移。
 */
export abstract class AttachmentService extends Service {
  /** 本 provider 接受的单张图片字节上限。 */
  readonly maxBytes: number

  /** 本 provider 接受的单份文件字节上限。 */
  readonly maxFileBytes: number

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param maxBytes - 单张图片字节上限；缺省 10 MiB。
   * @param maxFileBytes - 单份文件字节上限；缺省 25 MiB。
   */
  protected constructor(
    ctx: Context,
    maxBytes: number = DEFAULT_MAX_IMAGE_BYTES,
    maxFileBytes: number = DEFAULT_MAX_FILE_BYTES,
  ) {
    super(ctx, 'attachments')
    this.maxBytes = maxBytes
    this.maxFileBytes = maxFileBytes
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
   * 校验一份非图片文件并交给 provider 持久化。
   *
   * 不限图片白名单：只要 mediaType 形如 `type/subtype`、字节非空且不超过
   * `maxFileBytes`。相同字节得到同一个引用；校验失败不写任何东西。
   * @param input - mediaType、base64 字节与展示名。
   * @returns 已持久化的文件引用。
   */
  async putFile(input: PutFileInput): Promise<FileAttachmentRef> {
    const mediaType = assertFileMediaType(input.mediaType)
    if (typeof input.name !== 'string' || input.name.trim() === '') {
      throw new AttachmentError('INVALID_FILE', 'file attachment name must be a non-empty string')
    }
    const bytes = decodeBase64(input.data)
    if (bytes.byteLength === 0) {
      throw new AttachmentError('EMPTY_FILE', 'file data must not be empty')
    }
    if (bytes.byteLength > this.maxFileBytes) {
      throw new AttachmentError(
        'TOO_LARGE',
        `file is ${bytes.byteLength} bytes; limit is ${this.maxFileBytes}`,
      )
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const path = this.fileLocation({ id: sha256, mediaType, size: bytes.byteLength, sha256, name: input.name })
    const ref: FileAttachmentRef = Object.freeze({
      id: sha256,
      mediaType,
      size: bytes.byteLength,
      sha256,
      name: input.name,
      path,
    })
    await this.storeFile(ref, bytes)
    return ref
  }

  /**
   * 读回一张图片，并校验引用仍能对上存储内容。
   * @param ref - 要读取的引用。
   * @returns MIME 与 base64 字节。
   */
  abstract read(ref: ImageAttachmentRef): Promise<StoredImage>

  /**
   * 判断引用对应的图片字节是否还在。
   * @param ref - 要检查的引用。
   * @returns 存在时为 true；引用非法或不存在时为 false。
   */
  abstract has(ref: ImageAttachmentRef): Promise<boolean>

  /**
   * 读回一份文件，并校验引用仍能对上存储内容。
   * @param ref - 要读取的引用。
   * @returns MIME 与 base64 字节。
   */
  abstract readFile(ref: FileAttachmentRef): Promise<StoredFile>

  /**
   * 把图片字节写进 provider 的存储；去重与原子性由 provider 负责。
   * @param ref - 已校验的引用。
   * @param bytes - 解码后的字节。
   */
  protected abstract store(ref: ImageAttachmentRef, bytes: Uint8Array): Promise<void>

  /**
   * 文件字节所在目录的绝对路径。
   *
   * 文件工具要按引用里的地址读它，边界检查也需要知道这个目录；目录由 provider
   * 决定，所以由 provider 回答，读方不自己拼。
   */
  abstract readonly fileDirectory: string

  /**
   * 由文件身份推出存储位置；与 {@link storeFile} 写的位置必须一致。
   *
   * 公开是因为读方也用它：下载路由只拿得到 sha 与 mediaType，不能自己拼路径。
   * @param ref - 除 `path` 之外的文件身份。
   * @returns 绝对路径。
   */
  abstract fileLocation(ref: Omit<FileAttachmentRef, 'path'>): string

  /**
   * 把文件字节写进 provider 的存储；去重与原子性由 provider 负责。
   * @param ref - 已校验的引用（含位置）。
   * @param bytes - 解码后的字节。
   */
  protected abstract storeFile(ref: FileAttachmentRef, bytes: Uint8Array): Promise<void>
}

declare module 'cordis' {
  interface Context {
    /** 由具体 provider 提供的附件服务。 */
    attachments: AttachmentService
  }
}
