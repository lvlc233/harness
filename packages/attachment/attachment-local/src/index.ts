/**
 * 本地附件 provider：把图片写进 `<home>/attachments/<sha256>.<ext>`。
 *
 * 内容寻址、同字节去重；写入走临时文件 + rename，读时核对摘要；按 home
 * 隔离，重启后仅凭路径即可 `has()` / `read()`。
 *
 * @module @new-harness/attachment-local
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from 'cordis'
import {
  AttachmentError,
  AttachmentService,
  imageExtension,
  refSha256,
} from '@new-harness/attachment'
import type { ImageAttachmentRef, StoredImage } from '@new-harness/attachment'

/** `LocalAttachmentService` 的选项。 */
export interface LocalAttachmentOptions {
  /** harness home；图片落在它下面的 `attachments/`。 */
  readonly home: string
  /** 单张图片字节上限；缺省 10 MiB。 */
  readonly maxBytes?: number
}

/**
 * 把图片存到本地磁盘的附件 provider。
 *
 * 一个文件对应一个 sha256；同一内容重复 `put()` 不会重写。目录在第一次写入
 * 时才创建，卸载 provider 不删文件。
 */
export class LocalAttachmentService extends AttachmentService {
  private readonly directory: string

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param options - home 与可选上限。
   */
  constructor(ctx: Context, options: LocalAttachmentOptions) {
    super(ctx, options.maxBytes)
    this.directory = join(options.home, 'attachments')
  }

  /**
   * 把一个已校验的引用写到磁盘；目标已存在时直接复用。
   * @param ref - 已校验的引用。
   * @param bytes - 解码后的字节。
   */
  protected async store(ref: ImageAttachmentRef, bytes: Uint8Array): Promise<void> {
    const target = this.pathOf(ref)
    if (await this.has(ref)) return
    await mkdir(this.directory, { recursive: true })
    // 临时文件放同一目录，rename 才是同一卷内的原子替换。
    const temporary = join(this.directory, `.${ref.sha256}.${process.pid}.${randomUUID()}.tmp`)
    await writeFile(temporary, bytes, { flag: 'wx' })
    try {
      await rename(temporary, target)
    } catch (error) {
      // Windows 上 rename 不能覆盖已存在的目标：并发写入同一内容时，谁先到都算成功。
      if (await this.has(ref)) {
        await rm(temporary, { force: true })
        return
      }
      await rm(temporary, { force: true })
      throw error
    }
  }

  /**
   * 读取引用对应的字节，并核对 sha256 与引用一致。
   * @param ref - 要读取的引用。
   * @returns MIME 与 base64 字节。
   */
  async read(ref: ImageAttachmentRef): Promise<StoredImage> {
    const target = this.pathOf(ref)
    let bytes: Buffer
    try {
      bytes = await readFile(target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new AttachmentError('MISSING', `attachment "${ref.sha256}" is not stored in ${this.directory}`)
      }
      throw error
    }
    const actual = createHash('sha256').update(bytes).digest('hex')
    if (actual !== ref.sha256) {
      throw new AttachmentError(
        'CORRUPT',
        `attachment "${ref.sha256}" hashes to ${actual} on disk`,
      )
    }
    return { mediaType: ref.mediaType, data: bytes.toString('base64') }
  }

  /**
   * 检查引用对应的文件是否存在。
   * @param ref - 要检查的引用。
   * @returns 文件存在且是普通文件时为 true。
   */
  async has(ref: ImageAttachmentRef): Promise<boolean> {
    let target: string
    try {
      target = this.pathOf(ref)
    } catch {
      return false
    }
    try {
      const info = await stat(target)
      return info.isFile()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }

  /**
   * 由引用推出存储路径；引用非法时抛错。
   * @param ref - 附件引用。
   * @returns 绝对文件路径。
   */
  private pathOf(ref: ImageAttachmentRef): string {
    return join(this.directory, `${refSha256(ref)}${imageExtension(ref.mediaType)}`)
  }
}
