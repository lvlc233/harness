/**
 * 会话宿主：持有“当前 harness”，负责新建、切换与释放。
 *
 * 不拥有 HTTP、页面或模型选择；`create` 由宿主提供。切换会先释放旧 harness，
 * 避免两个 agent 同时写同一会话。
 *
 * @module @new-harness/host-sessions
 */

import type { Harness } from '@new-harness/base'

/** 要打开的会话目标。 */
export interface SessionTarget {
  /** 目标会话 id；缺省表示新会话。 */
  readonly sessionId?: string
  /** 新会话使用的 agent 模式（preset）。 */
  readonly preset?: string
}

/** `SessionHost` 的选项。 */
export interface SessionHostOptions {
  /**
   * 创建一个 harness。
   * @param target - 会话 id 与可选模式。
   */
  create(target: SessionTarget): Promise<Harness>
  /** 可选的初始 harness；提供时不再调用 create。 */
  initial?: Harness
}

/**
 * 把字符串或目标对象规范化为目标对象。
 * @param target - 字符串视为 sessionId。
 * @returns 规范化目标。
 */
function normalize(target: string | SessionTarget | undefined): SessionTarget {
  if (typeof target === 'string') return { sessionId: target }
  return target ?? {}
}

/** 管理当前会话的宿主。 */
export class SessionHost {
  private readonly create: (target: SessionTarget) => Promise<Harness>
  private current: Harness | undefined
  private opening: Promise<Harness> | undefined

  /**
   * @param options - 创建函数与可选初始 harness。
   */
  constructor(options: SessionHostOptions) {
    this.create = options.create
    this.current = options.initial
  }

  /** 当前 harness；尚未打开时抛错。 */
  get active(): Harness {
    if (this.current === undefined) throw new Error('no active session')
    return this.current
  }

  /** 当前 session id；尚未打开时为 undefined。 */
  get sessionId(): string | undefined {
    return this.current?.sessionId
  }

  /**
   * 切换到指定会话，或新建一个会话。
   * @param target - 目标会话 id 或 `{ sessionId, preset }`；缺省新建。
   * @returns 新的 harness。
   */
  async switch(target?: string | SessionTarget): Promise<Harness> {
    if (this.opening !== undefined) return await this.opening
    const normalized = normalize(target)
    this.opening = (async () => {
      const previous = this.current
      this.current = undefined
      if (previous !== undefined) await previous.dispose()
      this.current = await this.create(normalized)
      return this.current
    })()
    try {
      return await this.opening
    } finally {
      this.opening = undefined
    }
  }

  /** 释放当前 harness。 */
  async dispose(): Promise<void> {
    const current = this.current
    this.current = undefined
    if (current !== undefined) await current.dispose()
  }
}
