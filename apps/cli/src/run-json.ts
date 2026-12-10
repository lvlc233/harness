/**
 * `run --json`：把一轮 headless run 输出成逐行 JSON 事件。
 *
 * 事件词汇与 Web 宿主 SSE 相同（`delta` / `tool` / `present` / `action` /
 * `error` / `done`），一行一个 JSON 对象：stdout 上除了事件之外没有别的输出，
 * 失败也走 `error` + `done` 并带非零退出码。这里只改输出形状，run 的语义不变：
 * 一条 prompt、跑完就退出。
 *
 * @module @new-harness/cli/run-json
 */

import { createHarness } from '@new-harness/base'
import type { HarnessOptions } from '@new-harness/base'

/** 模型正文增量。 */
interface DeltaEvent {
  readonly type: 'delta'
  readonly text: string
}

/** 工具调用或工具结果；`phase` 区分两者。 */
type ToolEvent =
  | {
    readonly type: 'tool'
    readonly phase: 'call'
    readonly callId: string
    readonly name: string
    readonly arguments: string
  }
  | {
    readonly type: 'tool'
    readonly phase: 'result'
    readonly callId: string
    readonly content: string
    readonly isError: boolean
  }

/** 一次 present：上屏成功带块，失败带错误文本。 */
type PresentEvent =
  | {
    readonly type: 'present'
    readonly ok: true
    readonly by: string
    readonly reason: string
    readonly form: string
    readonly blocks: readonly unknown[]
  }
  | {
    readonly type: 'present'
    readonly ok: false
    readonly error: string
  }

/** 一次能力动作：执行成功带接收记录，失败带错误文本。 */
type ActionEvent =
  | {
    readonly type: 'action'
    readonly ok: true
    readonly action: string
    readonly title: string
    readonly args: unknown
    readonly receipt?: string
    readonly result?: unknown
    readonly stateVersion?: unknown
  }
  | {
    readonly type: 'action'
    readonly ok: false
    readonly error: string
    readonly action?: string
    readonly title?: string
    readonly args?: unknown
  }

/** 一轮失败：模型/工具/组装错误。 */
interface ErrorEvent {
  readonly type: 'error'
  readonly message: string
}

/** 收尾事件：最终正文、是否成功与退出码。 */
interface DoneEvent {
  readonly type: 'done'
  readonly ok: boolean
  readonly exitCode: number
  readonly text: string
  readonly sessionId?: string
}

/** 一条 `run --json` 事件。 */
export type RunJsonEvent = DeltaEvent | ToolEvent | PresentEvent | ActionEvent | ErrorEvent | DoneEvent

/** 一次 `run --json` 的结果。 */
export interface RunJsonResult {
  /** 进程退出码：成功 0，失败 1。 */
  readonly exitCode: number
}

/**
 * 映射需要的记录事件形状：只读 `seq`、`type` 与 `data`。
 */
export interface RecordEventLike {
  readonly seq: number
  readonly type: string
  readonly data: unknown
}

/**
 * 把一条错误压成一行文本。
 * @param error - 捕获到的错误。
 * @returns 错误消息。
 */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 把一条会话记录事件映射成要写出的 JSON 事件。
 *
 * 只映射输出面关心的类型：工具调用/结果、present、action；其余记录事件
 * （用户消息、请求日志、轮次边界等）不出一行。
 * @param event - 会话记录事件。
 * @returns 零到多条 JSON 事件，保持记录里的先后顺序。
 */
export function jsonEventsOf(event: RecordEventLike): readonly RunJsonEvent[] {
  switch (event.type) {
    case 'assistant/message': {
      const data = event.data as { toolCalls?: readonly { callId: string; name: string; arguments: string }[] }
      return (data.toolCalls ?? []).map((call) => ({
        type: 'tool',
        phase: 'call',
        callId: call.callId,
        name: call.name,
        arguments: call.arguments,
      }))
    }
    case 'tool/result': {
      const data = event.data as { callId: string; content: string; isError?: boolean }
      return [{
        type: 'tool',
        phase: 'result',
        callId: data.callId,
        content: data.content,
        isError: data.isError === true,
      }]
    }
    case 'present/action': {
      const data = event.data as { by: string; reason: string; form: string; blocks: readonly unknown[] }
      return [{
        type: 'present',
        ok: true,
        by: data.by,
        reason: data.reason,
        form: data.form,
        blocks: data.blocks,
      }]
    }
    case 'present/failed': {
      const data = event.data as { error: string }
      return [{ type: 'present', ok: false, error: data.error }]
    }
    case 'action/result': {
      const data = event.data as {
        action: string
        title: string
        args: unknown
        receipt?: string
        result?: unknown
        stateVersion?: unknown
      }
      return [{
        type: 'action',
        ok: true,
        action: data.action,
        title: data.title,
        args: data.args,
        ...(data.receipt === undefined ? {} : { receipt: data.receipt }),
        ...(data.result === undefined ? {} : { result: data.result }),
        ...(data.stateVersion === undefined ? {} : { stateVersion: data.stateVersion }),
      }]
    }
    case 'action/failed': {
      const data = event.data as { error: string; action?: string; title?: string; args?: unknown }
      return [{
        type: 'action',
        ok: false,
        error: data.error,
        ...(data.action === undefined ? {} : { action: data.action }),
        ...(data.title === undefined ? {} : { title: data.title }),
        ...(data.args === undefined ? {} : { args: data.args }),
      }]
    }
    default:
      return []
  }
}

/**
 * 跑一轮并把事件写成 JSON 行。
 *
 * 只订阅本轮新写入的记录事件（`startSeq` 之后）：`--resume` 时历史不进输出。
 * 无论成功失败，最后都会写一条 `done`；模型/工具失败先写 `error`。
 * @param prompt - 用户输入。
 * @param options - harness 选项。
 * @param write - 事件写出函数。
 * @returns 退出码。
 */
export async function runJson(
  prompt: string,
  options: HarnessOptions,
  write: (event: RunJsonEvent) => void,
): Promise<RunJsonResult> {
  let harness
  try {
    harness = await createHarness(options)
  } catch (error) {
    const message = describe(error)
    write({ type: 'error', message })
    write({ type: 'done', ok: false, exitCode: 1, text: '' })
    return { exitCode: 1 }
  }
  const startSeq = harness.record.seq
  let text = ''
  let failure: string | undefined
  const disposers: Array<() => void> = []
  try {
    disposers.push(harness.ctx.on('loop/delta', (_agent, chunk) => {
      write({ type: 'delta', text: chunk })
    }))
    disposers.push(harness.ctx.on('record/append', (record, event) => {
      if (record.id !== harness.record.id) return
      if (event.seq < startSeq) return
      if (event.type === 'assistant/message') {
        text = String((event.data as { content: string }).content)
      }
      for (const item of jsonEventsOf(event)) write(item)
    }))
    try {
      harness.agent.send({ content: prompt })
      await harness.agent.whenIdle()
    } catch (error) {
      failure = describe(error)
    }
  } finally {
    for (const dispose of disposers) dispose()
    try {
      await harness.dispose()
    } catch (error) {
      // 释放失败也是这一轮失败：走 error 事件，不让它变成一条普通文本。
      failure ??= describe(error)
    }
  }
  if (failure !== undefined) write({ type: 'error', message: failure })
  const exitCode = failure === undefined ? 0 : 1
  write({ type: 'done', ok: failure === undefined, exitCode, text, sessionId: harness.sessionId })
  return { exitCode }
}
