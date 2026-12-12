/**
 * 本地文件系统 provider：把 `ctx.fs` 实现为真实磁盘，根目录固定。
 *
 * 所有路径先解析到根目录内再操作；`readOnly` 时拒绝写入。符号链接仍可能
 * 逃出根目录，这是本实现的已知边界。
 *
 * @module @new-harness/fs-local
 */

import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import type { Context } from 'cordis'
import { FsService } from '@new-harness/fs'
import type { FsEntry, FsStat } from '@new-harness/fs'

/** `LocalFsProvider` 的选项。 */
export interface LocalFsOptions {
  /** 根目录；所有路径限制在它下面。 */
  readonly root: string
  /** 只读；默认 false。 */
  readonly readOnly?: boolean
  /**
   * 根目录之外仍可读的目录（绝对路径）。
   *
   * 附件落在工作区外的 home 下时，模型按引用里的路径读它；写入仍然只在根目录内，
   * 所以这些目录只放宽 `read` 与 `stat`。
   */
  readonly extraReadRoots?: readonly string[]
}

/**
 * 把路径限制在根目录内。
 * @param root - 已解析的根目录。
 * @param path - 绝对或相对路径。
 * @returns 绝对路径。
 */
function insideRoot(root: string, path: string, extraRoots: readonly string[] = []): string {
  const target = resolve(path)
  if (target === root || target.startsWith(root + sep)) return target
  const readable = extraRoots.some((extra) => {
    const allowed = resolve(extra)
    return target === allowed || target.startsWith(allowed + sep)
  })
  if (!readable) throw new Error(`path "${path}" escapes the filesystem root`)
  return target
}

/** 本地文件系统 provider。 */
export class LocalFsProvider extends FsService {
  private readonly rootPath: string
  private readonly readOnly: boolean
  private readonly extraReadRoots: readonly string[]
  /** 工作区根；让 consumer 能用同一套根语义约束模型给的路径。 */
  readonly root = (): string => this.rootPath

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param options - 根目录与只读开关。
   */
  constructor(ctx: Context, options: LocalFsOptions) {
    super(ctx)
    this.rootPath = resolve(options.root)
    this.readOnly = options.readOnly === true
    this.extraReadRoots = Object.freeze((options.extraReadRoots ?? []).map((path) => resolve(path)))
  }

  /**
   * 读取文件。
   * @param path - 绝对路径。
   * @param maxBytes - 最大字节数。
   * @returns 内容。
   */
  async read(path: string, maxBytes: number): Promise<Uint8Array> {
    const target = insideRoot(this.rootPath, path, this.extraReadRoots)
    const info = await stat(target)
    if (!info.isFile()) throw new Error(`"${path}" is not a file`)
    if (info.size > maxBytes) throw new Error(`"${path}" is ${info.size} bytes; limit is ${maxBytes}`)
    return await readFile(target)
  }

  /**
   * 写入文件。
   * @param path - 绝对路径。
   * @param data - 内容。
   */
  async write(path: string, data: Uint8Array): Promise<void> {
    if (this.readOnly) throw new Error('filesystem is read-only')
    const target = insideRoot(this.rootPath, path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, data)
  }

  /**
   * 列出目录。
   * @param path - 绝对路径。
   * @returns 排序后的目录项。
   */
  async list(path: string): Promise<readonly FsEntry[]> {
    const target = insideRoot(this.rootPath, path)
    const entries = await readdir(target, { withFileTypes: true })
    return Object.freeze(entries
      .map((entry) => ({ name: entry.name, directory: entry.isDirectory(), ...(entry.isSymbolicLink() ? { symlink: true } : {}) }))
      .sort((left, right) => left.name.localeCompare(right.name)))
  }

  /**
   * 读取状态。
   * @param path - 绝对路径。
   * @returns 文件状态。
   */
  async stat(path: string): Promise<FsStat> {
    const target = insideRoot(this.rootPath, path, this.extraReadRoots)
    const info = await stat(target)
    return { isFile: info.isFile(), isDirectory: info.isDirectory(), size: info.size, mtimeMs: info.mtimeMs }
  }
}
