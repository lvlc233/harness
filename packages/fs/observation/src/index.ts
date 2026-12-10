/**
 * 文件观察策略：记住读过哪些文件及其 mtime/size，覆盖写之前要求先读且未过期。
 *
 * 这是进程内状态，不读盘；`tool-fs` 在读取后记录、写入前检查。它不能替代
 * 权限或沙箱，只防止 agent 在没看过当前内容时盲写。
 *
 * @module @new-harness/fs-observation
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'

/** 一次读取时的文件戳。 */
export interface FileStamp {
  /** 修改时间（epoch 毫秒）。 */
  readonly mtimeMs: number
  /** 字节数。 */
  readonly size: number
}

/** 写入检查结果。 */
export type WriteCheck = 'ok' | 'unread' | 'stale'

/** 进程内的文件观察记录。 */
export class FsObservationPolicy extends Service {
  private readonly seen = new Map<string, FileStamp>()

  /**
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'fsObservation')
  }

  /**
   * 记录一次读取。
   * @param path - 绝对路径。
   * @param stamp - 读取时的文件戳。
   */
  recordRead(path: string, stamp: FileStamp): void {
    this.seen.set(path, stamp)
  }

  /**
   * 检查能否覆盖写。
   * @param path - 绝对路径。
   * @param current - 当前文件戳；文件不存在时省略。
   * @returns `ok`、`unread` 或 `stale`。
   */
  checkWrite(path: string, current: FileStamp | undefined): WriteCheck {
    if (current === undefined) return 'ok'
    const previous = this.seen.get(path)
    if (previous === undefined) return 'unread'
    if (previous.mtimeMs !== current.mtimeMs || previous.size !== current.size) return 'stale'
    return 'ok'
  }

  /**
   * 本会话读过或写过的文件，按首次登记的先后。
   *
   * 返回全部登记项，不做过滤：调用方自己决定要哪一部分。
   * @returns 绝对路径。
   */
  observed(): readonly string[] {
    return Object.freeze([...this.seen.keys()])
  }

  /**
   * 忘记一个文件的读取记录。
   * @param path - 绝对路径。
   */
  forget(path: string): void {
    this.seen.delete(path)
  }

  /** 清空全部记录。 */
  clear(): void {
    this.seen.clear()
  }
}

declare module 'cordis' {
  interface Context {
    /** 文件观察策略。 */
    fsObservation: FsObservationPolicy
  }
}
