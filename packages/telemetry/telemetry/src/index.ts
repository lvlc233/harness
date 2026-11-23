/**
 * 本地遥测：把 agent 相位/错误与 record 追加写成 JSONL。
 *
 * 默认关闭，由宿主显式 attach；只写本地文件，不上传。写入串行排队，
 * `flush()` 等待落盘。
 *
 * @module @new-harness/telemetry
 */

import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from 'cordis'

/** 一条遥测记录。 */
export type TelemetryRecord =
  | { readonly at: number; readonly type: 'phase'; readonly agent: string; readonly next: string }
  | { readonly at: number; readonly type: 'error'; readonly agent: string; readonly message: string }
  | {
    readonly at: number
    readonly type: 'event'
    readonly record: string
    readonly eventType: string
    readonly seq: number
  }

/** `attachTelemetry()` 的选项。 */
export interface TelemetryOptions {
  /** harness home。 */
  readonly home: string
  /** 当前时间来源；测试用。 */
  readonly now?: () => number
}

/** 一个已挂载的遥测器。 */
export interface Telemetry {
  /** 文件路径。 */
  readonly path: string
  /** 当前各类记录计数。 */
  readonly counts: Readonly<Record<string, number>>
  /** 等待所有写入完成。 */
  flush(): Promise<void>
  /** 停止监听；队列中的写入仍会 flush。 */
  close(): Promise<void>
}

/**
 * 挂载遥测。
 * @param ctx - 要观察的 context。
 * @param options - home 与时间来源。
 * @returns 遥测句柄。
 */
export function attachTelemetry(ctx: Context, options: TelemetryOptions): Telemetry {
  const path = join(options.home, 'telemetry.jsonl')
  const counts: Record<string, number> = {}
  const disposers: Array<() => void> = []
  let chain = Promise.resolve()
  let closed = false

  const write = (record: TelemetryRecord): void => {
    if (closed) return
    counts[record.type] = (counts[record.type] ?? 0) + 1
    if (record.type === 'event') {
      counts[`event:${record.eventType}`] = (counts[`event:${record.eventType}`] ?? 0) + 1
    }
    chain = chain.then(async () => {
      await mkdir(options.home, { recursive: true })
      await appendFile(path, JSON.stringify(record) + '\n', 'utf8')
    })
  }

  const at = (): number => (options.now ?? Date.now)()
  disposers.push(ctx.on('agent/phase', (agent, _previous, next) => {
    write({ at: at(), type: 'phase', agent: String(agent.id), next })
  }))
  disposers.push(ctx.on('agent/error', (agent, error) => {
    write({
      at: at(),
      type: 'error',
      agent: String(agent.id),
      message: error instanceof Error ? error.message : String(error),
    })
  }))
  disposers.push(ctx.on('record/append', (record, event) => {
    write({
      at: at(),
      type: 'event',
      record: String(record.id),
      eventType: event.type,
      seq: event.seq,
    })
  }))

  return {
    path,
    counts,
    async flush(): Promise<void> {
      await chain
    },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      for (const dispose of disposers.splice(0)) dispose()
      await chain
    },
  }
}
