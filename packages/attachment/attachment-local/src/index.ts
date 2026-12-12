/**
 * 本地附件 provider：把图片与文件写进 `<home>/attachments/<sha256>.<ext>`。
 *
 * 内容寻址、同字节去重；写入走临时文件 + rename，读时核对摘要；按 home
 * 隔离，重启后仅凭路径即可 `has()` / `read()`。
 *
 * 图片扩展名由 MIME 决定（png/jpeg/webp/gif）；文件扩展名由 mediaType 推出，
 * 与展示名无关，因此读取方只凭引用里的 mediaType 就能重建路径。
 *
 * 总量配额由 `maxTotalBytes` 控制（缺省 1 GiB），超限时 `put()`/`putFile()`
 * 抛 `QUOTA_EXCEEDED`，不自动删除任何文件。`gc()` 只删除没有被任何会话日志
 * 引用的附件，由调用方显式触发。
 *
 * @module @new-harness/attachment-local
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { join } from 'node:path'
import type { Context } from 'cordis'
import {
  AttachmentError,
  AttachmentService,
  fileExtension,
  imageExtension,
  refSha256,
} from '@new-harness/attachment'
import type {
  FileAttachmentRef,
  ImageAttachmentRef,
  StoredFile,
  StoredImage,
} from '@new-harness/attachment'

/** 附件存储的缺省总量上限：1 GiB。 */
export const DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES = 1024 * 1024 * 1024

/** `gc()` 的结果。 */
export interface AttachmentGcResult {
  /** 被删除的文件数。 */
  readonly removed: number
  /** 被删除文件的总字节数。 */
  readonly bytes: number
}

/** `LocalAttachmentService` 的选项。 */
export interface LocalAttachmentOptions {
  /** harness home；图片与文件落在它下面的 `attachments/`。 */
  readonly home: string
  /** 单张图片字节上限；缺省 10 MiB。 */
  readonly maxBytes?: number
  /** 单份文件字节上限；缺省 25 MiB。 */
  readonly maxFileBytes?: number
  /** 附件目录的总量上限；缺省 1 GiB。 */
  readonly maxTotalBytes?: number
  /**
   * 是否在启动时先清理一次未被任何会话引用的附件；缺省 false。
   *
   * 自动删除是破坏性动作，不能作为挂载的隐式副作用；需要时显式开启，或调用
   * `gc()` / CLI 入口。开启时首次写入会等这次清理结束再落盘。
   */
  readonly gcOnStart?: boolean
}

/** 一条被会话日志引用的 64 位小写十六进制 id（当前实现里就是 sha256）。 */
const SHA_PATTERN = /[0-9a-f]{64}/g

/**
 * 把图片与文件存到本地磁盘的附件 provider。
 *
 * 一个文件对应一个 sha256；同一内容重复写入不会重写。目录在第一次写入时才
 * 创建，卸载 provider 不删文件。
 */
export class LocalAttachmentService extends AttachmentService {
  /** 附件目录的总量上限。 */
  readonly maxTotalBytes: number

  private readonly home: string
  private readonly directory: string

  /** 文件字节所在目录；文件工具按它做只读边界。 */
  readonly fileDirectory: string
  /** 已写字节的缓存；首次写入或读取前按目录扫描一次，写入成功后累加。 */
  private cachedTotalBytes: number | undefined
  /** 启动清理；首次写入前等它结束，避免误删刚写入的附件。 */
  private readonly startupGc: Promise<void> | undefined

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param options - home 与可选上限。
   */
  constructor(ctx: Context, options: LocalAttachmentOptions) {
    super(ctx, options.maxBytes, options.maxFileBytes)
    this.home = options.home
    this.directory = join(this.home, 'attachments')
    this.fileDirectory = this.directory
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES
    this.startupGc = options.gcOnStart === true
      ? this.gc().then(() => undefined).catch(() => undefined)
      : undefined
  }

  /**
   * 统计附件目录的总字节数；目录不存在时为 0。
   * @returns 现有附件文件的总字节数。
   */
  async totalBytes(): Promise<number> {
    if (this.cachedTotalBytes !== undefined) return this.cachedTotalBytes
    const total = await this.scanTotalBytes()
    this.cachedTotalBytes = total
    return total
  }

  /**
   * 删除没有被任何会话日志引用的附件文件。
   *
   * 扫描 `<home>/attachments/*` 与 `<home>/sessions/*.jsonl`：日志里出现过某个
   * sha256/id 的附件一律保留，其余删除。只处理文件名以 64 位十六进制开头的
   * 普通文件，临时文件与其它文件不动。返回删除数与字节数，不自动执行。
   * @returns 删除的文件数与字节数。
   */
  async gc(): Promise<AttachmentGcResult> {
    const referenced = await this.referencedIds()
    let removed = 0
    let bytes = 0
    for (const entry of await this.listDirectory()) {
      if (!entry.isFile()) continue
      const sha = entry.name.slice(0, 64)
      if (entry.name[64] !== '.' || !/^[0-9a-f]{64}$/.test(sha)) continue
      if (referenced.has(sha)) continue
      const target = join(this.directory, entry.name)
      let size = 0
      try {
        size = (await stat(target)).size
      } catch {
        continue
      }
      await rm(target, { force: true })
      removed += 1
      bytes += size
    }
    // 删除后缓存不再可靠：下次配额判定重新扫描。
    this.cachedTotalBytes = undefined
    return { removed, bytes }
  }

  /**
   * 把一个已校验的图片引用写到磁盘；目标已存在时直接复用。
   * @param ref - 已校验的引用。
   * @param bytes - 解码后的字节。
   */
  protected async store(ref: ImageAttachmentRef, bytes: Uint8Array): Promise<void> {
    if (this.startupGc !== undefined) await this.startupGc
    await this.writeOnce(this.pathOf(ref), ref.sha256, bytes)
  }

  /**
   * 把一个已校验的文件引用写到磁盘；目标已存在时直接复用。
   * @param ref - 已校验的引用。
   * @param bytes - 解码后的字节。
   */
  protected async storeFile(ref: FileAttachmentRef, bytes: Uint8Array): Promise<void> {
    if (this.startupGc !== undefined) await this.startupGc
    await this.writeOnce(ref.path, ref.sha256, bytes)
  }

  /**
   * 读取引用对应的图片字节，并核对 sha256 与引用一致。
   * @param ref - 要读取的引用。
   * @returns MIME 与 base64 字节。
   */
  async read(ref: ImageAttachmentRef): Promise<StoredImage> {
    const data = await this.readVerified(this.pathOf(ref), ref.sha256)
    return { mediaType: ref.mediaType, data }
  }

  /**
   * 读取引用对应的文件字节，并核对 sha256 与引用一致。
   * @param ref - 要读取的引用。
   * @returns MIME 与 base64 字节。
   */
  async readFile(ref: FileAttachmentRef): Promise<StoredFile> {
    const data = await this.readVerified(ref.path, ref.sha256)
    return { mediaType: ref.mediaType, data }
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
    return await this.exists(target)
  }

  /**
   * 由图片引用推出存储路径；引用非法时抛错。
   * @param ref - 附件引用。
   * @returns 绝对文件路径。
   */
  private pathOf(ref: ImageAttachmentRef): string {
    return join(this.directory, `${refSha256(ref)}${imageExtension(ref.mediaType)}`)
  }

  /**
   * 由文件身份推出存储路径；mediaType 非法时抛错。
   * @param ref - 除 `path` 之外的文件身份。
   * @returns 绝对文件路径。
   */
  fileLocation(ref: Omit<FileAttachmentRef, 'path'>): string {
    return join(this.directory, `${refSha256(ref)}${fileExtension(ref.mediaType)}`)
  }

  /**
   * 原子写入：目标已存在时直接复用；否则先检查总量配额再写。
   * @param target - 目标路径。
   * @param sha256 - 内容摘要，用于临时文件名。
   * @param bytes - 解码后的字节。
   */
  private async writeOnce(target: string, sha256: string, bytes: Uint8Array): Promise<void> {
    if (await this.exists(target)) return
    await this.reserve(bytes.byteLength)
    await mkdir(this.directory, { recursive: true })
    // 临时文件放同一目录，rename 才是同一卷内的原子替换。
    const temporary = join(this.directory, `.${sha256}.${process.pid}.${randomUUID()}.tmp`)
    await writeFile(temporary, bytes, { flag: 'wx' })
    try {
      await rename(temporary, target)
    } catch (error) {
      // Windows 上 rename 不能覆盖已存在的目标：并发写入同一内容时，谁先到都算成功。
      if (await this.exists(target)) {
        await rm(temporary, { force: true })
        return
      }
      await rm(temporary, { force: true })
      throw error
    }
    this.cachedTotalBytes = (this.cachedTotalBytes ?? 0) + bytes.byteLength
  }

  /**
   * 按总量配额预占字节；超限时先做一次受控回收，仍超才抛 `QUOTA_EXCEEDED`。
   *
   * 回收就是 `gc()`：只删没有被任何会话日志引用的附件，临时文件与引用中的
   * 附件都不动。它不会为了给这次写入腾地方而删掉仍被引用的字节；回收后仍放
   * 不下时，写入以稳定错误失败。
   * @param extra - 即将写入的字节数。
   */
  private async reserve(extra: number): Promise<void> {
    const total = await this.totalBytes()
    if (total + extra <= this.maxTotalBytes) return
    const reclaimed = await this.gc()
    if (reclaimed.removed === 0) {
      throw new AttachmentError(
        'QUOTA_EXCEEDED',
        `attachments use ${total} bytes; adding ${extra} would exceed the ${this.maxTotalBytes} byte quota`,
      )
    }
    // gc() 让缓存失效：重新扫描后才能确认回收是否足够。
    const after = await this.totalBytes()
    if (after + extra <= this.maxTotalBytes) return
    throw new AttachmentError(
      'QUOTA_EXCEEDED',
      `attachments use ${after} bytes after reclaiming ${reclaimed.bytes}; adding ${extra} would exceed the ${this.maxTotalBytes} byte quota`,
    )
  }

  /**
   * 扫描附件目录得到总字节数；目录不存在时为 0。
   * @returns 现有附件文件的总字节数。
   */
  private async scanTotalBytes(): Promise<number> {
    let total = 0
    for (const entry of await this.listDirectory()) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue
      try {
        total += (await stat(join(this.directory, entry.name))).size
      } catch {
        // 并发删除时跳过：统计是配额判定用的近似值，不因一个文件消失而失败。
      }
    }
    return total
  }

  /**
   * 列出附件目录；目录不存在时返回空列表。
   * @returns 目录项。
   */
  private async listDirectory(): Promise<Dirent[]> {
    try {
      return await readdir(this.directory, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  /**
   * 收集会话日志里出现过的 64 位十六进制 id。
   * @returns 被引用的 id 集合；日志目录不存在时为空集。
   */
  private async referencedIds(): Promise<Set<string>> {
    const referenced = new Set<string>()
    const sessions = join(this.home, 'sessions')
    let files: string[]
    try {
      files = await readdir(sessions)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return referenced
      throw error
    }
    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue
      let text: string
      try {
        text = await readFile(join(sessions, file), 'utf8')
      } catch {
        // 读不了的日志不当作引用：宁可保留附件，也不因一个坏文件误删。
        continue
      }
      for (const match of text.matchAll(SHA_PATTERN)) referenced.add(match[0])
    }
    return referenced
  }

  /**
   * 读文件并核对 sha256；缺失报 MISSING，摘要不一致报 CORRUPT。
   * @param target - 要读取的路径。
   * @param sha256 - 引用声明的摘要。
   * @returns base64 字节。
   */
  private async readVerified(target: string, sha256: string): Promise<string> {
    let bytes: Buffer
    try {
      bytes = await readFile(target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new AttachmentError('MISSING', `attachment "${sha256}" is not stored in ${this.directory}`)
      }
      throw error
    }
    const actual = createHash('sha256').update(bytes).digest('hex')
    if (actual !== sha256) {
      throw new AttachmentError('CORRUPT', `attachment "${sha256}" hashes to ${actual} on disk`)
    }
    return bytes.toString('base64')
  }

  /**
   * 判断一个绝对路径是否已有普通文件。
   * @param target - 绝对路径。
   * @returns 存在且是普通文件时为 true。
   */
  private async exists(target: string): Promise<boolean> {
    try {
      const info = await stat(target)
      return info.isFile()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }
}
