/**
 * 一次性运行：装好 harness，发一条输入，等轮次结束，返回最终 assistant 文本。
 *
 * 面向脚本与 CI：不读终端、不询问、不循环。失败时也会释放 harness。
 *
 * @module @new-harness/headless
 */

import { createHarness } from '@new-harness/base'
import type { HarnessOptions } from '@new-harness/base'

/** 一次运行的结果。 */
export interface HeadlessResult {
  /** 本轮最终的 assistant 文本。 */
  readonly text: string
  /** 会话 id。 */
  readonly sessionId: string
}

/**
 * 跑一轮并返回结果。
 * @param prompt - 用户输入。
 * @param options - harness 选项。
 * @returns 最终文本与会话 id。
 */
export async function runOnce(prompt: string, options: HarnessOptions = {}): Promise<HeadlessResult> {
  if (typeof prompt !== 'string' || prompt.trim().length === 0) {
    throw new Error('prompt must be a non-empty string')
  }
  const harness = await createHarness(options)
  try {
    // 旁路写入（任务生命周期、agent 间消息）可能还在队列里：切点与读取都要先等
    // 队列排空，否则会漏掉本轮的事件或把上一轮的算进来。
    await harness.record.settled()
    const startSeq = harness.record.seq
    harness.agent.send({ content: prompt })
    await harness.agent.whenIdle()
    await harness.record.settled()
    const events = harness.record.events()
    let text = ''
    for (let index = startSeq; index < events.length; index += 1) {
      const event = events[index]!
      if (event.type === 'assistant/message') text = String((event.data as { content: string }).content)
    }
    return { text, sessionId: harness.sessionId }
  } finally {
    await harness.dispose()
  }
}
