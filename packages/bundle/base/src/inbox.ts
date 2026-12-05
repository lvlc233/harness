/**
 * 会话排队（v1）：运行中允许把后续消息排到当前轮之后，同一会话串行执行。
 *
 * 队列只活在进程内：没有事件、没有 header、没有 record 条目；进程退出或
 * harness 释放后队列消失。恢复会话不会重放队列，消息在自己真正执行时才以
 * `user/message`（source `queue`）进入 record。Steering 不走这里——它直接写
 * 当前轮的 record，由 loop 的 driver 完成。
 *
 * @module @new-harness/base/inbox
 */

import type { AgentHandle } from '@new-harness/agent'

/** 一条排队消息的只读投影。 */
export interface QueuedMessage {
  /** 队列内稳定 id，形如 `queue-1`；只在本次进程内有效。 */
  readonly id: string
  /** 原样文本。 */
  readonly content: string
  /** 入队时间（epoch 毫秒）。 */
  readonly at: number
}

/** {@link SessionInbox} 的选项。 */
export interface SessionInboxOptions {
  /** 该会话的 agent handle；队列通过它投递与等待空闲。 */
  readonly agent: AgentHandle
}

/**
 * 会话级内存队列。
 *
 * 入队只追加，不动 agent；pump 在队列非空时启动：先等 agent 空闲（失败/取消
 * 也继续下一条，不吞队），再以 `source: 'queue'` 投递一条，等它跑完，循环到
 * 队列耗尽。删除只对尚未投递的条目有效；已经投递（in-flight）的条目返回
 * false，由调用方报冲突。
 */
export class SessionInbox {
  private readonly agent: AgentHandle
  private readonly entries: QueuedMessage[] = []
  private nextId = 1
  private pumping = false
  private disposed = false

  /**
   * @param options - 目标 agent handle。
   */
  constructor(options: SessionInboxOptions) {
    this.agent = options.agent
  }

  /**
   * 把一条消息排到当前轮之后。
   * @param content - 非空文本。
   * @returns 入队后的投影。
   */
  enqueue(content: string): QueuedMessage {
    if (this.disposed) throw new Error('session inbox is disposed')
    if (typeof content !== 'string' || content.trim() === '') {
      throw new Error('queued message must be non-empty text')
    }
    const entry: QueuedMessage = { id: `queue-${this.nextId}`, content, at: Date.now() }
    this.nextId += 1
    this.entries.push(entry)
    void this.#pump()
    return { ...entry }
  }

  /**
   * 列出尚未投递的排队消息（不含 in-flight 条目）。
   * @returns 按入队顺序的投影。
   */
  list(): readonly QueuedMessage[] {
    return this.entries.map((entry) => ({ ...entry }))
  }

  /**
   * 删除一条尚未投递的排队消息。
   * @param id - 队列 id。
   * @returns 是否删除成功；in-flight 或不存在时 false。
   */
  remove(id: string): boolean {
    const index = this.entries.findIndex((entry) => entry.id === id)
    if (index < 0) return false
    this.entries.splice(index, 1)
    return true
  }

  /** 停止 pump 并清空队列；不取消已经开始的轮。 */
  dispose(): void {
    this.disposed = true
    this.entries.length = 0
  }

  /** 依次投递队列，直到队列耗尽或被释放。 */
  async #pump(): Promise<void> {
    if (this.pumping || this.disposed) return
    this.pumping = true
    try {
      while (!this.disposed && this.entries.length > 0) {
        // 当前轮还没结束时先等它；失败/取消也只结算这一轮，不丢后面的队列。
        try {
          await this.agent.whenIdle()
        } catch {
          // 上一轮失败或取消：继续下一条。
        }
        if (this.disposed) return
        const entry = this.entries.shift()
        if (entry === undefined) return
        try {
          // 让当前 SSE/HTTP 请求先收尾，再开始排队的一轮，避免把两轮的增量搅在
          // 同一个流里。
          await new Promise<void>((resolve) => setTimeout(resolve, 0))
          this.agent.send({ content: entry.content, source: 'queue' })
          await this.agent.whenIdle()
        } catch (error) {
          // 这一轮失败或取消不吞队：后面的条目继续跑；失败本身在历史里有对应
          // 的 turn/end outcome，这里再补一条宿主日志。
          process.stderr.write(
            `session inbox: queued message ${entry.id} did not complete: ${error instanceof Error ? error.message : String(error)}\n`,
          )
        }
      }
    } finally {
      this.pumping = false
    }
  }
}
