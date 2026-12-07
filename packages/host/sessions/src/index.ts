/**
 * 会话宿主：持有多个已打开的 harness，并标记当前 active 会话。
 *
 * 切换只改变 active，不销毁已打开的会话；关闭宿主时统一 dispose。这样同一
 * 进程可以在会话之间来回切换而不重建上下文。
 *
 * @module @new-harness/host-sessions
 */

import type { Harness } from '@new-harness/base'

/** 要打开的会话目标。 */
export interface SessionTarget {
  /** 目标会话 id；缺省表示新会话。 */
  readonly sessionId?: string
  /**
   * 要选的 Agent 模式 id。
   *
   * 只在**创建**会话时生效：核心没有运行时的 setMode，已打开的会话带着自己的
   * 模式，这里不假装能换。给已打开的会话传一个不同的模式会抛错。
   */
  readonly mode?: string
}

/** `SessionHost` 的选项。 */
export interface SessionHostOptions {
  /**
   * 创建一个 harness。
   * @param target - 会话 id。
   */
  create(target: SessionTarget): Promise<Harness>
  /** 可选的初始 harness；提供时直接作为 active。 */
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
  private readonly sessions = new Map<string, Harness>()
  private activeId: string | undefined
  private queue: Promise<unknown> = Promise.resolve()

  /**
   * @param options - 创建函数与可选初始 harness。
   */
  constructor(options: SessionHostOptions) {
    this.create = options.create
    if (options.initial !== undefined) {
      this.sessions.set(options.initial.sessionId, options.initial)
      this.activeId = options.initial.sessionId
    }
  }

  /** 当前 harness；尚未打开时抛错。 */
  get active(): Harness {
    const harness = this.activeId === undefined ? undefined : this.sessions.get(this.activeId)
    if (harness === undefined) throw new Error('no active session')
    return harness
  }

  /** 当前 session id；尚未打开时为 undefined。 */
  get sessionId(): string | undefined {
    return this.activeId
  }

  /**
   * 按 id 取一个已打开的会话。
   * @param sessionId - 会话 id。
   * @returns harness；未打开时为 undefined。
   */
  get(sessionId: string): Harness | undefined {
    return this.sessions.get(sessionId)
  }

  /**
   * 切换到指定会话；已打开则直接复用，否则创建。
   * @param target - 目标会话 id；缺省新建。
   * @returns 新的 active harness。
   */
  async switch(target?: string | SessionTarget): Promise<Harness> {
    // 不同 target 不能合并：两个标签页同时切换不同会话时，后来者必须拿到
    // 自己请求的 harness，不能静默复用前一个 opening。
    const run = this.queue.then(async () => await this.switchNow(target))
    this.queue = run.catch(() => undefined)
    return await run
  }

  /**
   * 串行执行一次切换。
   * @param target - 目标会话 id；缺省新建。
   * @returns 新的 active harness。
   */
  private async switchNow(target?: string | SessionTarget): Promise<Harness> {
    const normalized = normalize(target)
    if (normalized.sessionId !== undefined) {
      const existing = this.sessions.get(normalized.sessionId)
      if (existing !== undefined) {
        // 模式不可热切换：同一个会话要换模式只能换一个新会话。
        if (normalized.mode !== undefined && normalized.mode !== existing.mode.id) {
          throw new Error(
            `session "${normalized.sessionId}" is already open with mode "${existing.mode.id}"; `
            + `mode "${normalized.mode}" needs a new session`,
          )
        }
        this.activeId = normalized.sessionId
        return existing
      }
    }
    const harness = await this.create(normalized)
    this.sessions.set(harness.sessionId, harness)
    this.activeId = harness.sessionId
    return harness
  }

  /**
   * 在同一个会话上切换 Agent 模式。
   *
   * 会话数据属于会话，不属于模式：模式切换时释放旧 harness、用同一个 sessionId
   * 和新模式重新 resume，消息与记录留在原会话里。调用方负责保证当前没有在跑的
   * 一轮；这里不做空闲判断。
   *
   * @param sessionId - 已打开的会话 id。
   * @param mode - 目标模式 id。
   * @returns 新模式下的 harness。
   */
  async switchMode(sessionId: string, mode: string): Promise<Harness> {
    const existing = this.sessions.get(sessionId)
    if (existing === undefined) throw new Error(`session "${sessionId}" is not open`)
    if (existing.mode.id === mode) {
      this.activeId = sessionId
      return existing
    }
    // 先释放旧 harness（落盘、停止监听），再按新模式恢复同一个会话。
    this.sessions.delete(sessionId)
    await existing.dispose()
    const next = await this.create({ sessionId, mode })
    this.sessions.set(next.sessionId, next)
    this.activeId = next.sessionId
    return next
  }

  /** 释放全部已打开的 harness。 */
  async dispose(): Promise<void> {
    const harnesses = [...this.sessions.values()]
    this.sessions.clear()
    this.activeId = undefined
    for (const harness of harnesses) await harness.dispose()
  }
}
