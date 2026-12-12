/**
 * 程序化客户端：在 `createHarness` 之上提供 `run(prompt)` 与事件回调。
 *
 * 不复制组装逻辑；所有服务、工具与会话仍由 base 提供。SDK 只负责：
 * 订阅流式/工具事件、把一次 run 收敛成最终文本、暴露 session id 与 close。
 *
 * @module @new-harness/sdk
 */

import { createHarness } from '@new-harness/base'
import type { Harness, HarnessOptions } from '@new-harness/base'

/** SDK 事件。 */
export type SdkEvent =
  | { readonly type: 'delta'; readonly text: string }
  | { readonly type: 'tool'; readonly name: string }
  | { readonly type: 'tool-result'; readonly content: string; readonly isError: boolean }
  | { readonly type: 'done'; readonly content: string }

/** `createClient()` 的选项。 */
export interface SdkOptions extends HarnessOptions {
  /** 每个事件都会调用一次。 */
  readonly onEvent?: (event: SdkEvent) => void
}

/** 一个程序化客户端。 */
export interface HarnessClient {
  /** 当前会话 id。 */
  readonly sessionId: string
  /**
   * 跑一轮并返回这一轮的最终 assistant 文本。
   * @param prompt - 用户输入。
   * @returns 最终文本。
   */
  run(prompt: string): Promise<string>
  /** 释放 harness。 */
  close(): Promise<void>
}

/**
 * 创建客户端。
 * @param options - harness 选项与事件回调。
 * @returns 客户端。
 */
export async function createClient(options: SdkOptions = {}): Promise<HarnessClient> {
  const { onEvent, ...harnessOptions } = options
  const harness: Harness = await createHarness(harnessOptions)
  const emit = (event: SdkEvent): void => {
    onEvent?.(event)
  }

  const disposers: Array<() => void> = []
  disposers.push(harness.ctx.on('loop/delta', (_agent, text) => {
    emit({ type: 'delta', text })
  }))
  disposers.push(harness.ctx.on('record/append', (record, event) => {
    if (record.id !== harness.record.id) return
    if (event.type === 'assistant/message') {
      const data = event.data as { toolCalls?: readonly { name: string }[] }
      for (const call of data.toolCalls ?? []) emit({ type: 'tool', name: call.name })
    } else if (event.type === 'tool/result') {
      const data = event.data as { content: string; isError?: boolean }
      emit({ type: 'tool-result', content: data.content, isError: data.isError === true })
    }
  }))

  let closed = false
  return {
    sessionId: harness.sessionId,
    async run(prompt: string): Promise<string> {
      if (closed) throw new Error('client is closed')
      if (typeof prompt !== 'string' || prompt.trim().length === 0) {
        throw new Error('prompt must be a non-empty string')
      }
      // 旁路写入可能还在队列里：切点与读取都要先等队列排空。
      await harness.record.settled()
      const startSeq = harness.record.seq
      harness.agent.send({ content: prompt })
      await harness.agent.whenIdle()
      await harness.record.settled()
      const events = harness.record.events()
      let content = ''
      for (let index = startSeq; index < events.length; index += 1) {
        const event = events[index]!
        if (event.type === 'assistant/message') content = String((event.data as { content: string }).content)
      }
      emit({ type: 'done', content })
      return content
    },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      for (const dispose of disposers.splice(0)) dispose()
      await harness.dispose()
    },
  }
}
