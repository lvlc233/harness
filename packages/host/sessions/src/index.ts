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
  /**
   * 只建 harness，不写会话 mode 头（模式切换的 staging 阶段）。
   *
   * 普通会话创建不能设置它：模式头是会话事实，不是 staging 的中间状态。
   */
  readonly deferModeMeta?: boolean
  /**
   * 从这个 harness 接管会话的写权。
   *
   * 一个会话文件同一时刻只有一个写者：新建的 harness 要接同一个已打开的会话时
   * 必须显式交接，否则第二个写者会各自编号。交接后旧 harness 的 record 改绑到新
   * context；交接失败（staging 建不起来）时旧会话完全不受影响。
   */
  readonly takeOverFrom?: Harness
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
   * 在同一个会话上切换 Agent 模式（两阶段提交）。
   *
   * 阶段：
   * 1. 用同一个 sessionId + 新模式建一个 **staging** harness；它还没有进入
   *    sessions 表，也没有成为 active，因此失败时旧会话完全不受影响；
   * 2. 调 `commit` 把模式/pin 元数据原子落盘（宿主把它和会话头写在同一次
   *    writeSessionMeta 里）；commit 失败就释放 staging，旧会话继续可用；
   * 3. 激活 staging（进入 sessions 表并成为 active）；
   * 4. 释放旧 harness；释放失败不回滚切换，新 harness 已经能服务同一个会话，
   *    失败作为可观察结果抛给调用方。
   *
   * 目标模式就是当前模式时不需要 staging（没有 harness 要重建），但 `commit`
   * 仍然要跑：pin 是独立于模式的事实，不能因为模式没变就把「用户固定了这个
   * 方式」丢掉。这一步只写会话头，失败如实抛给调用方，active 不变。
   *
   * 调用方负责在会话锁里保证当前没有在跑的一轮；这里不做空闲判断。
   *
   * @param sessionId - 已打开的会话 id。
   * @param mode - 目标模式 id。
   * @param options - 可选的元数据提交回调（两阶段提交的第二阶段）。
   * @returns 新模式下的 harness。
   */
  async switchMode(
    sessionId: string,
    mode: string,
    options: {
      readonly commit?: (next: Harness) => Promise<void>
      /** 旧 harness 清理失败时的可观察回调；清理失败不影响切换结果。 */
      readonly onDisposeError?: (error: unknown) => void
    } = {},
  ): Promise<Harness> {
    const existing = this.sessions.get(sessionId)
    if (existing === undefined) throw new Error(`session "${sessionId}" is not open`)
    if (existing.mode.id === mode) {
      this.activeId = sessionId
      // 同模式也要提交元数据：pin 可能变了，模式没变不代表没有事要落盘。
      await options.commit?.(existing)
      return existing
    }
    // 阶段 1：只建 staging，不进入 sessions、不成为 active；staging 不写 mode 头。
    // staging 接管写权：同一个会话文件不能有两个写者，所以新建的 harness 必须从
    // existing 手里把 record 与写权一起接过来，而不是自己再 open 一次。
    const next = await this.create({ sessionId, mode, deferModeMeta: true, takeOverFrom: existing })
    try {
      // 阶段 2：原子写模式/pin 元数据；失败释放 staging，旧会话仍可用。
      await options.commit?.(next)
    } catch (error) {
      // 回滚必须先把写权交回旧 harness：dispose 不会释放一条已经交出去的会话，
      // 但旧 harness 少了写权就再也写不进这个会话，等于把「可用」变成「只读」。
      try {
        await next.ctx.sessionPersistence.handOver(sessionId, existing.ctx.sessionPersistence)
      } catch (handBackError) {
        throw new Error(
          `mode switch metadata commit failed (${error instanceof Error ? error.message : String(error)}); `
          + `handing the session back to the previous harness also failed: `
          + `${handBackError instanceof Error ? handBackError.message : String(handBackError)}`,
        )
      }
      await next.dispose().catch((disposeError: unknown) => {
        throw new Error(
          `mode switch metadata commit failed (${error instanceof Error ? error.message : String(error)}); `
          + `staging harness also failed to dispose: ${disposeError instanceof Error ? disposeError.message : String(disposeError)}`,
        )
      })
      throw error
    }
    // 阶段 3：激活。
    this.sessions.set(sessionId, next)
    this.activeId = sessionId
    // 阶段 4：释放旧 harness。已经在 active 的新 harness 不受清理失败影响；
    // 清理失败只作为可观察事件交给宿主，不让 API 把已完成的切换报成失败。
    try {
      await existing.dispose()
    } catch (error) {
      options.onDisposeError?.(error)
    }
    return next
  }

  /**
   * 检查会话运行时是否还有 Agent 或作业在执行。
   * @param sessionId - 目标会话 id。
   * @returns 阻止关闭的真实原因；空闲或未打开时无阻碍。
   */
  closeBlocker(sessionId: string): string | undefined {
    const harness = this.sessions.get(sessionId)
    if (harness === undefined) return undefined
    if (harness.ctx.agents.list().some((agent) => agent.phase !== 'idle')) return 'session has an active agent'
    const jobs = harness.ctx.get('jobs') as { list(owner?: string): readonly { status: string }[] } | undefined
    if (jobs?.list(sessionId).some((job) => job.status === 'running' || job.status === 'stopping')) return 'session has an active background job'
    return undefined
  }

  /**
   * 释放指定会话的运行时与写租约，不删除保存记录。
   * @param sessionId - 非 active 的会话 id。
   */
  async close(sessionId: string): Promise<void> {
    if (this.activeId === sessionId) throw new Error('cannot close active session')
    const blocker = this.closeBlocker(sessionId)
    if (blocker !== undefined) throw new Error(blocker)
    const harness = this.sessions.get(sessionId)
    if (harness === undefined) return
    this.sessions.delete(sessionId)
    await harness.dispose()
  }

  /** 释放全部已打开的 harness。 */
  async dispose(): Promise<void> {
    const harnesses = [...this.sessions.values()]
    this.sessions.clear()
    this.activeId = undefined
    for (const harness of harnesses) await harness.dispose()
  }
}
