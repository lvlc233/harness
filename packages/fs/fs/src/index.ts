/**
 * 文件系统 seam：`ctx.fs` 的 service definition。
 *
 * 这里只声明接口，不读盘。Provider 决定根目录、沙箱、远程或内存实现；
 * Consumer（工具）只依赖这组方法。路径由 provider 自己限制，工具不再直接
 * 调用 `node:fs`。
 *
 * @module @new-harness/fs
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'

/** 目录项。 */
export interface FsEntry {
  /** 文件名。 */
  readonly name: string
  /** 是否为目录。 */
  readonly directory: boolean
  /** 是否为符号链接；provider 可以提供，consumer 可据此跳过。 */
  readonly symlink?: boolean
}

/** 文件状态。 */
export interface FsStat {
  /** 是否为普通文件。 */
  readonly isFile: boolean
  /** 是否为目录。 */
  readonly isDirectory: boolean
  /** 字节数。 */
  readonly size: number
  /** 修改时间（epoch 毫秒）；provider 可选提供。 */
  readonly mtimeMs?: number
}

/**
 * 文件系统 provider 的接口。
 *
 * 所有路径都是绝对路径；provider 负责拒绝根目录之外的路径。
 */
export abstract class FsService extends Service {
  /**
   * 工作区根目录的绝对路径；有固定根的 provider 提供它。
   *
   * 可选：内存或远程实现可能没有单一根。需要把「模型给的路径」约束到工作区的
   * consumer 先读它，取不到时自己兜底（例如用进程工作目录）。
   */
  readonly root?: () => string | undefined

  /**
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'fs')
  }

  /**
   * 读取文件。
   * @param path - 绝对路径。
   * @param maxBytes - 允许的最大字节数。
   * @returns 文件内容。
   */
  abstract read(path: string, maxBytes: number): Promise<Uint8Array>

  /**
   * 写入文件，必要时创建父目录。
   * @param path - 绝对路径。
   * @param data - 内容。
   */
  abstract write(path: string, data: Uint8Array): Promise<void>

  /**
   * 列出目录项。
   * @param path - 绝对路径。
   * @returns 排序后的目录项。
   */
  abstract list(path: string): Promise<readonly FsEntry[]>

  /**
   * 读取状态。
   * @param path - 绝对路径。
   * @returns 文件状态。
   */
  abstract stat(path: string): Promise<FsStat>
}

declare module 'cordis' {
  interface Context {
    /** 由具体 provider 提供的文件系统服务。 */
    fs: FsService
  }
}
