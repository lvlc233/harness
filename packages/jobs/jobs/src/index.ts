/**
 * 后台任务系统：`ctx.jobs` 注册表、进程本地实现，以及 `job_start` / `job_list` /
 * `job_output` / `job_kill` 四个工具。
 *
 * 任务属于启动它的会话（owner）：别的会话读不到、也停不了；`owner` 省略的任务
 * 对任何调用方开放。注册与结算同步写 `job/start` / `job/end` 到 owner 的 record，
 * 所以 resume 之后仍能列出历史任务，但**不会重放执行**——输出环只活在进程里。
 *
 * 输出有两套读取：模型侧 `read()` 推进该任务的游标，只把新内容交给模型；人类
 * 观察（`readAt()` / HTTP 接口）按绝对字节偏移读同一份有界环，从不移动游标。
 *
 * @module @new-harness/jobs
 */

import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { Service } from 'cordis'
import type { Context } from 'cordis'
import type { Agent } from '@new-harness/agent'
import type { ApprovalService } from '@new-harness/approval'
import type { SandboxService } from '@new-harness/sandbox'
import type { SubprocessHandle, SubprocessService } from '@new-harness/subprocess'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** 任务的公开状态。 */
export type JobStatus = 'running' | 'stopping' | 'completed' | 'killed' | 'failed'

/** 一个任务的只读投影；每次读取都给一份新对象。 */
export interface JobView {
  /** 稳定 id，形如 `shell-<16 位小写十六进制>`。 */
  readonly id: string
  /** 任务类型，例如 `shell`。 */
  readonly kind: string
  /** 一行可读标签。 */
  readonly label: string
  /** 拥有任务的会话 id；省略表示无主（对任何调用方开放）。 */
  readonly owner?: string
  /** 发起这次 attempt 的入口（`job_start` / `task_start` / `task_retry` 等）；省略时无入口信息。 */
  readonly tool?: string
  /** 当前状态。 */
  readonly status: JobStatus
  /** 进程退出码；没有进程或尚未结算时省略。 */
  readonly exitCode?: number | null
  /** 启动时间（epoch 毫秒）。 */
  readonly startedAt: number
  /** 结算时间（epoch 毫秒）；未结算时省略。 */
  readonly endedAt?: number
  /** 累计追加的 UTF-8 字节数。 */
  readonly outputBytes: number
  /** 有界环里保留内容起始的绝对字节偏移。 */
  readonly retainedFrom: number
  /** 环里当前保留的字节数。 */
  readonly retainedBytes: number
  /** 模型游标已经消费到的绝对字节偏移。 */
  readonly consumedBytes: number
  /** 结算说明（取消原因、超时、失败详情）；没有时省略。 */
  readonly detail?: string
}

/** 一次输出的读取结果。 */
export interface JobOutputRead {
  /** 读取时的任务投影。 */
  readonly job: JobView
  /** 读到的文本；环已淘汰的部分不会再出现。 */
  readonly output: string
  /** 这段文本起始的绝对字节偏移。 */
  readonly from: number
  /** 这段文本结束的绝对字节偏移。 */
  readonly nextOffset: number
  /** 因环淘汰而读不到的字节数（相对于请求起点）。 */
  readonly lostBytes: number
}

/** `wait()` 的结果。 */
export interface JobWaitResult {
  /** 等待结束时的任务投影。 */
  readonly job: JobView
  /** 等到超时仍未结算时为 true。 */
  readonly timedOut: boolean
}

/** 生产方拿到的任务句柄。 */
export interface JobHandle {
  /** 任务 id。 */
  readonly id: string
  /**
   * 追加输出；`stdout` / `stderr` 会进入模型可见的输出环，`log` 只到观察者。
   * @param channel - 输出通道。
   * @param text - 要追加的文本。
   */
  append(channel: 'stdout' | 'stderr' | 'log', text: string): void
  /**
   * 注册取消实现；`kill()` 会调用它。
   * @param cancel - 取消函数；可以返回 promise。
   */
  onCancel(cancel: () => void | Promise<void>): void
}

/** 生产方 `run()` 的返回。 */
export interface JobRunResult {
  /** 结算状态；省略时按退出码推断（0 为 completed，否则 failed）。 */
  readonly status?: 'completed' | 'killed' | 'failed'
  /** 进程退出码。 */
  readonly exitCode?: number | null
  /** 结算说明。 */
  readonly detail?: string
}

/** 注册一个任务的输入。 */
export interface JobSpec {
  /** 任务类型，例如 `shell`；用于 id 前缀。 */
  readonly kind: string
  /** 一行可读标签。 */
  readonly label: string
  /** 拥有任务的会话 id；省略表示无主任务。 */
  readonly owner?: string
  /** 发起任务的工具名；写入 `job/start`。 */
  readonly tool?: string
  /**
   * 生产方：注册成功后异步调用；返回时任务结算。
   * @param handle - 追加输出与注册取消的句柄。
   * @returns 结算结果。
   */
  readonly run: (handle: JobHandle) => Promise<JobRunResult>
}

/** `JobsService` 的选项。 */
export interface JobsOptions {
  /** 每个 owner（或无主桶）同时运行/停止中的任务上限；默认 10。 */
  readonly maxConcurrentJobsPerOwner?: number
  /** 运行期保留的输出字节上限；默认 256 KiB。 */
  readonly retainBytes?: number
  /** 结算后保留的输出字节上限；默认 16 KiB。 */
  readonly settledRetainBytes?: number
  /** `kill()` 等待生产方结算的上限；默认 5 秒。 */
  readonly killTimeoutMs?: number
}

/** 默认并发上限。 */
const DEFAULT_MAX_CONCURRENT = 10

/** 默认运行期输出保留量：256 KiB。 */
const DEFAULT_RETAIN_BYTES = 256 * 1024

/** 默认结算后保留量：16 KiB。 */
const DEFAULT_SETTLED_RETAIN_BYTES = 16 * 1024

/** 默认 kill 等待上限。 */
const DEFAULT_KILL_TIMEOUT_MS = 5_000

/** id 前缀允许的字符。 */
const KIND_PATTERN = /^[a-zA-Z0-9_-]+$/

/** 一个任务的有界输出环。 */
interface OutputRing {
  /** 保留的文本。 */
  text: string
  /** `text` 起始的绝对字节偏移。 */
  start: number
  /** 累计追加的字节数（不含淘汰）。 */
  total: number
}

/** 内部任务记录。 */
interface TrackedJob {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly owner?: string
  readonly tool?: string
  readonly startedAt: number
  readonly ring: OutputRing
  /** 启动时就解析好的 owner record；结算（含 teardown）不再重新查注册表。 */
  readonly record?: RecordAppender
  readonly waiters: Array<(job: JobView) => void>
  status: JobStatus
  endedAt?: number
  exitCode?: number | null
  detail?: string
  consumedBytes: number
  settled: boolean
  killReason?: string
  cancel?: () => void | Promise<void>
}

/** record 服务的最小形状；本包不依赖 record 包的类型。 */
interface RecordAppender {
  /**
   * 追加一条事件。
   * @param type - 事件类型。
   * @param data - 事件负载。
   */
  append(type: string, data: unknown): Promise<unknown>
}

/** record 注册表的最小形状。 */
interface RecordRegistry {
  /**
   * 按 id 取 record。
   * @param id - record id（与 owner 会话 id 相同）。
   */
  get(id: string): RecordAppender | undefined
}

/**
 * 求一段文本的 UTF-8 字节数。
 * @param text - 文本。
 * @returns 字节数。
 */
function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * 从字符串开头丢掉若干 UTF-8 字节（不切开多字节字符）。
 * @param text - 原文本。
 * @param bytes - 最多要丢掉的字节数。
 * @returns 剩余文本与实际丢掉的字数。
 */
function dropLeadingBytes(text: string, bytes: number): { readonly text: string; readonly dropped: number } {
  if (bytes <= 0) return { text, dropped: 0 }
  let consumed = 0
  let index = 0
  while (index < text.length) {
    const code = text.codePointAt(index)!
    const size = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4
    if (consumed + size > bytes) break
    consumed += size
    index += code > 0xffff ? 2 : 1
  }
  return { text: text.slice(index), dropped: consumed }
}

/**
 * 从字符串里跳过若干 UTF-8 字节后取剩余文本（不切开多字节字符）。
 * @param text - 原文本。
 * @param bytes - 起始字节偏移。
 * @returns 从该字节偏移开始的文本。
 */
function sliceFromBytes(text: string, bytes: number): string {
  return dropLeadingBytes(text, bytes).text
}

/**
 * 把环裁剪到上限；`keepFrom` 之前的字节保证保留。
 *
 * `keepFrom` 是绝对字节偏移：运行期传 `Infinity`（环是尽力预览，只看保留量），
 * 结算与终态读取传模型游标（未消费字节一个都不能丢）。
 * @param ring - 输出环。
 * @param limit - 目标字节上限。
 * @param keepFrom - 不能丢到的绝对偏移；默认不设下限。
 */
function trimRing(ring: OutputRing, limit: number, keepFrom = Number.POSITIVE_INFINITY): void {
  let length = byteLength(ring.text)
  while (length > limit) {
    const maxDrop = keepFrom - ring.start
    if (maxDrop <= 0) break
    const drop = Math.min(length - limit, maxDrop)
    if (drop <= 0) break
    const dropped = dropLeadingBytes(ring.text, drop)
    if (dropped.dropped === 0) break
    ring.text = dropped.text
    ring.start += dropped.dropped
    length -= dropped.dropped
  }
}

/**
 * 后台任务注册表（`ctx.jobs`）。
 *
 * 一份实例服务一个 harness 进程；注册、结算、输出环与模型游标都在内存里，
 * 生命周期事件同步写进 owner 的 record。服务释放时取消所有存活任务并等待
 * 生产方结算；等待超时就强制标成 `killed`，不让释放卡住。
 */
export class JobsService extends Service {
  private readonly jobs = new Map<string, TrackedJob>()
  private readonly maxConcurrent: number
  private readonly retainBytes: number
  private readonly settledRetainBytes: number
  private readonly killTimeoutMs: number
  private disposed = false

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param options - 并发、保留量与 kill 等待上限。
   */
  constructor(ctx: Context, options: JobsOptions = {}) {
    super(ctx, 'jobs')
    this.maxConcurrent = options.maxConcurrentJobsPerOwner ?? DEFAULT_MAX_CONCURRENT
    this.retainBytes = options.retainBytes ?? DEFAULT_RETAIN_BYTES
    this.settledRetainBytes = options.settledRetainBytes ?? DEFAULT_SETTLED_RETAIN_BYTES
    this.killTimeoutMs = options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS
    this.ctx.effect(() => async () => {
      await this.dispose()
    }, 'jobs.dispose()')
  }

  /**
   * 注册并启动一个任务。
   *
   * 预检（kind/label/run、并发上限）全部在注册前完成，拒绝不会留下 id 或执行
   * 资源。注册成功后异步调用生产方，立即返回 `running` 投影。
   * @param spec - 任务类型、标签、owner 与生产方。
   * @returns 新任务的投影。
   */
  async start(spec: JobSpec): Promise<JobView> {
    if (this.disposed) throw new Error('job registry is disposed')
    if (typeof spec.kind !== 'string' || !KIND_PATTERN.test(spec.kind)) {
      throw new Error('job kind must match [a-zA-Z0-9_-]+')
    }
    if (typeof spec.label !== 'string' || spec.label.trim() === '') {
      throw new Error('job label must be a non-empty string')
    }
    if (spec.owner !== undefined && (typeof spec.owner !== 'string' || spec.owner === '')) {
      throw new Error('job owner must be a non-empty session id or omitted')
    }
    if (typeof spec.run !== 'function') throw new Error('job spec.run must be a function')
    const active = this.activeCount(spec.owner)
    if (active >= this.maxConcurrent) {
      const bucket = spec.owner === undefined ? 'unowned jobs' : `session "${spec.owner}"`
      throw new Error(
        `job limit reached: ${bucket} already has ${active} running/stopping jobs (max ${this.maxConcurrent}); wait for one to finish or kill it`,
      )
    }
    const id = `${spec.kind}-${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const startedAt = Date.now()
    const record = spec.owner === undefined ? undefined : this.recordFor(spec.owner)
    const job: TrackedJob = {
      id,
      kind: spec.kind,
      label: spec.label,
      ...(spec.owner === undefined ? {} : { owner: spec.owner }),
      ...(spec.tool === undefined ? {} : { tool: spec.tool }),
      ...(record === undefined ? {} : { record }),
      startedAt,
      ring: { text: '', start: 0, total: 0 },
      waiters: [],
      status: 'running',
      consumedBytes: 0,
      settled: false,
    }
    this.jobs.set(id, job)
    await this.appendRecord(job, 'job/start', {
      id,
      kind: job.kind,
      label: job.label,
      startedAt,
      ...(job.tool === undefined ? {} : { tool: job.tool }),
    })
    this.ctx.emit('jobs/start', this.view(job))
    const handle: JobHandle = {
      id,
      append: (channel, text) => {
        // log 只到观察者：模型侧读取看不到它，所以不进输出环。
        if (channel === 'log') return
        this.appendOutput(job, text)
      },
      onCancel: (cancel) => {
        job.cancel = cancel
      },
    }
    void (async () => {
      try {
        const result = await spec.run(handle)
        this.settle(job, result)
      } catch (error) {
        this.settle(job, {
          status: job.killReason === undefined ? 'failed' : 'killed',
          detail: error instanceof Error ? error.message : String(error),
        })
      }
    })()
    return this.view(job)
  }

  /**
   * 列出调用方可见的任务：给了 owner 就是该会话自己的任务加所有无主任务，省略
   * owner 只列无主任务。按启动时间从新到旧。
   * @param owner - 调用方会话 id。
   * @returns 任务投影。
   */
  list(owner?: string): readonly JobView[] {
    const jobs: JobView[] = []
    for (const job of this.jobs.values()) {
      if (!this.visible(job, owner)) continue
      jobs.push(this.view(job))
    }
    return Object.freeze(jobs.sort((left, right) => right.startedAt - left.startedAt))
  }

  /**
   * 取一个可见任务。
   * @param id - 任务 id。
   * @param owner - 调用方会话 id。
   * @returns 任务投影；不存在或不可见时为 undefined。
   */
  get(id: string, owner?: string): JobView | undefined {
    const job = this.find(id, owner)
    return job === undefined ? undefined : this.view(job)
  }

  /**
   * 模型侧读取：从该任务的游标读到环末尾，并把游标推进到读到的末尾。
   * @param id - 任务 id。
   * @param owner - 调用方会话 id。
   * @returns 新内容与偏移信息。
   */
  read(id: string, owner?: string): JobOutputRead {
    const job = this.find(id, owner)
    if (job === undefined) throw new Error(`unknown or not visible job "${id}"`)
    const from = job.consumedBytes
    const effective = Math.max(from, job.ring.start)
    const output = sliceFromBytes(job.ring.text, effective - job.ring.start)
    const nextOffset = job.ring.total
    job.consumedBytes = nextOffset
    // 终态读取之后才把环收到结算上限；未消费字节已在 nextOffset 里消费掉。
    if (job.settled) trimRing(job.ring, this.settledRetainBytes, job.consumedBytes)
    return {
      job: this.view(job),
      output,
      from: effective,
      nextOffset,
      lostBytes: effective - from,
    }
  }

  /**
   * 人类观察读取：按绝对偏移读环，不推进模型游标。
   * @param id - 任务 id。
   * @param owner - 调用方会话 id。
   * @param offset - 起始绝对字节偏移；缺省从环起点读。
   * @returns 内容与偏移信息。
   */
  readAt(id: string, owner?: string, offset = 0): JobOutputRead {
    const job = this.find(id, owner)
    if (job === undefined) throw new Error(`unknown or not visible job "${id}"`)
    if (!Number.isInteger(offset) || offset < 0) throw new Error('offset must be a non-negative integer')
    const effective = Math.max(offset, job.ring.start)
    const output = sliceFromBytes(job.ring.text, effective - job.ring.start)
    return {
      job: this.view(job),
      output,
      from: effective,
      nextOffset: job.ring.total,
      lostBytes: effective - offset,
    }
  }

  /**
   * 等任务结算或超时。
   * @param id - 任务 id。
   * @param owner - 调用方会话 id。
   * @param timeoutMs - 等待上限，默认 30 秒。
   * @returns 结束时的投影与是否超时。
   */
  async wait(id: string, owner?: string, timeoutMs = 30_000): Promise<JobWaitResult> {
    const job = this.find(id, owner)
    if (job === undefined) throw new Error(`unknown or not visible job "${id}"`)
    if (job.settled) return { job: this.view(job), timedOut: false }
    const timedOut = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        const index = job.waiters.indexOf(waiter)
        if (index >= 0) job.waiters.splice(index, 1)
        resolve(true)
      }, timeoutMs)
      const waiter = (): void => {
        clearTimeout(timer)
        resolve(false)
      }
      job.waiters.push(waiter)
    })
    return { job: this.view(job), timedOut }
  }

  /**
   * 请求取消一个任务并等它结算。
   *
   * 先改状态为 `stopping`，再调生产方注册的取消实现；等不到结算时在
   * `killTimeoutMs` 后强制结算为 `killed`（说明里写明超时）。
   * @param id - 任务 id。
   * @param owner - 调用方会话 id。
   * @param reason - 取消原因；写进结算说明。
   * @returns 结算后的投影。
   */
  async kill(id: string, owner?: string, reason = 'cancelled by the user'): Promise<JobView> {
    const job = this.find(id, owner)
    if (job === undefined) throw new Error(`unknown or not visible job "${id}"`)
    if (job.settled) return this.view(job)
    job.killReason = reason
    job.status = 'stopping'
    const cancel = job.cancel
    if (cancel !== undefined) {
      try {
        await cancel()
      } catch (error) {
        job.detail = `cancel failed: ${error instanceof Error ? error.message : String(error)}`
      }
    }
    const waited = await this.wait(id, owner, this.killTimeoutMs)
    if (!job.settled) {
      // `settle()` 会把 killReason 拼到 detail 前面，这里只补超时事实。
      this.settle(job, {
        status: 'killed',
        detail: `cancel did not settle within ${this.killTimeoutMs}ms`,
      })
    }
    return job.settled ? this.view(job) : waited.job
  }

  /**
   * 丢掉一个已结算任务的记录；运行中的任务必须先 kill。
   * @param id - 任务 id。
   * @param owner - 调用方会话 id。
   * @returns 是否删除了记录。
   */
  remove(id: string, owner?: string): boolean {
    const job = this.find(id, owner)
    if (job === undefined || !job.settled) return false
    this.jobs.delete(id)
    return true
  }

  /**
   * 统计某个 owner（省略即无主桶）运行/停止中的任务数。
   * @param owner - 会话 id 或 undefined。
   * @returns 占用名额的任务数。
   */
  private activeCount(owner: string | undefined): number {
    let count = 0
    for (const job of this.jobs.values()) {
      if (job.owner !== owner) continue
      if (job.status === 'running' || job.status === 'stopping') count += 1
    }
    return count
  }

  /**
   * 判断调用方能否看见一个任务：无主任务对任何调用方可见，有主任务只对 owner。
   * @param job - 任务记录。
   * @param owner - 调用方会话 id。
   * @returns 可见时为 true。
   */
  private visible(job: TrackedJob, owner: string | undefined): boolean {
    return job.owner === undefined || job.owner === owner
  }

  /**
   * 按 id 找可见任务；不可见与不存在同样处理，不泄漏别人的 id。
   * @param id - 任务 id。
   * @param owner - 调用方会话 id。
   * @returns 任务记录；不可见时为 undefined。
   */
  private find(id: string, owner: string | undefined): TrackedJob | undefined {
    const job = this.jobs.get(id)
    if (job === undefined || !this.visible(job, owner)) return undefined
    return job
  }

  /**
   * 追加输出并裁剪运行期上限。
   * @param job - 任务记录。
   * @param text - 追加文本。
   */
  private appendOutput(job: TrackedJob, text: string): void {
    if (text === '') return
    job.ring.text += text
    job.ring.total += byteLength(text)
    trimRing(job.ring, this.retainBytes)
  }

  /**
   * 结算任务：只结算一次，裁剪到结算上限（保留模型未消费字节）、写 `job/end`、
   * 释放等待方并广播 `jobs/settled`。
   * @param job - 任务记录。
   * @param result - 生产方给出的结果。
   */
  private settle(job: TrackedJob, result: JobRunResult): void {
    if (job.settled) return
    job.settled = true
    // 已经请求过取消的任务一律结算为 killed：生产方可能只看到「退出码 1 / 信号」，
    // 那是取消的副作用而不是它自己失败。
    job.status = job.killReason !== undefined
      ? 'killed'
      : result.status ?? (result.exitCode === 0 ? 'completed' : 'failed')
    if (result.exitCode !== undefined) job.exitCode = result.exitCode
    job.endedAt = Date.now()
    // 取消原因与生产方的结论文本合并：两者都要让模型看得见。
    const detail = job.killReason === undefined
      ? result.detail
      : result.detail === undefined
        ? job.killReason
        : `${job.killReason}; ${result.detail}`
    if (detail !== undefined) job.detail = detail
    // 保留未消费字节：裁剪起点最多到模型游标，不能超过它。
    trimRing(job.ring, this.settledRetainBytes, job.consumedBytes)
    // 结算可能在同步回调里：这条提交不阻塞结算本身（内部已经捕获并上报失败），
    // 读方按 record.seq 切新增事件时用 record.settled() 等它排空。
    void this.appendRecord(job, 'job/end', {
      id: job.id,
      status: job.status,
      ...(job.exitCode === undefined ? {} : { exitCode: job.exitCode }),
      endedAt: job.endedAt,
      ...(job.detail === undefined ? {} : { detail: job.detail }),
    })
    const view = this.view(job)
    this.ctx.emit('jobs/settled', view)
    for (const waiter of job.waiters.splice(0)) waiter(view)
  }

  /**
   * 解析一个 owner 的 record；缺失时返回 undefined（调用方只记警告）。
   * @param owner - 会话 id。
   * @returns record 追加器或 undefined。
   */
  private recordFor(owner: string): RecordAppender | undefined {
    const records = this.ctx.get('records') as RecordRegistry | undefined
    return records?.get(owner)
  }

  /**
   * 把生命周期事件写进任务启动时解析到的 record。
   *
   * record 缺失（owner 不在本上下文）或追加失败时只写 stderr，不阻塞任务执行：
   * 消费方必须把不完整的生命周期历史保留为不完整。
   * @param job - 任务记录；无主任务没有 record，不写。
   * @param type - 事件类型。
   * @param data - 事件负载。
   */
  private async appendRecord(job: TrackedJob, type: 'job/start' | 'job/end', data: unknown): Promise<void> {
    const record = job.record
    if (record === undefined) {
      if (job.owner !== undefined) {
        process.stderr.write(`jobs: no record for owner "${job.owner}"; ${type} was not persisted\n`)
      }
      return
    }
    try {
      await record.append(type, data)
    } catch (error) {
      process.stderr.write(
        `jobs: failed to persist ${type} for "${job.owner ?? '(unowned)'}": ${error instanceof Error ? error.message : String(error)}\n`,
      )
    }
  }

  /**
   * 生成一份新的只读投影。
   * @param job - 任务记录。
   * @returns 投影。
   */
  private view(job: TrackedJob): JobView {
    return Object.freeze({
      id: job.id,
      kind: job.kind,
      label: job.label,
      ...(job.owner === undefined ? {} : { owner: job.owner }),
      ...(job.tool === undefined ? {} : { tool: job.tool }),
      status: job.status,
      ...(job.exitCode === undefined ? {} : { exitCode: job.exitCode }),
      startedAt: job.startedAt,
      ...(job.endedAt === undefined ? {} : { endedAt: job.endedAt }),
      outputBytes: job.ring.total,
      retainedFrom: job.ring.start,
      retainedBytes: byteLength(job.ring.text),
      consumedBytes: job.consumedBytes,
      ...(job.detail === undefined ? {} : { detail: job.detail }),
    })
  }

  /**
   * 释放：取消所有存活任务并等待结算；超时或取消抛错时强制结算为 `killed`。
   * @returns 全部任务结算后 resolve。
   */
  private async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const running = [...this.jobs.values()].filter((job) => !job.settled)
    for (const job of running) {
      job.status = 'stopping'
      job.killReason = 'teardown'
      try {
        await job.cancel?.()
      } catch (error) {
        job.detail = `cancel failed during teardown: ${error instanceof Error ? error.message : String(error)}`
      }
    }
    await Promise.all(running.map(async (job) => {
      if (job.settled) return
      await new Promise<void>((resolve) => {
        job.waiters.push(() => resolve())
        setTimeout(resolve, this.killTimeoutMs)
      })
    }))
    for (const job of running) {
      if (!job.settled) {
        this.settle(job, { status: 'killed', detail: 'teardown; producer did not settle in time' })
      }
    }
  }
}

/** 审批请求。 */
export interface JobApprovalRequest {
  /** 要执行的命令。 */
  readonly command: string
  /** 工作目录。 */
  readonly cwd: string
}

/** 审批函数。 */
export type JobApprover = (request: JobApprovalRequest) => boolean | Promise<boolean>

/** `mountJobTools()` 的选项。 */
export interface JobToolOptions extends JobsOptions {
  /** 工作目录。 */
  readonly cwd: string
  /** 启动任务的审批；缺省使用 ctx.approval，再缺省拒绝。 */
  readonly approve?: JobApprover
  /** 显式 approval；缺省使用 `ctx.approval`。 */
  readonly approval?: ApprovalService
  /** 显式 subprocess；缺省使用 `ctx.subprocess`。 */
  readonly subprocess?: SubprocessService
  /** 显式 sandbox；缺省按 agent.scopedSandbox → `ctx.sandbox` 解析，都没有时拒绝启动。 */
  readonly sandbox?: SandboxService
  /** 任务最长运行时间；省略表示不设内建上限，由调用方显式提供。 */
  readonly timeoutMs?: number
}

/**
 * 终止一个任务进程。
 *
 * `shell: true` 在 Windows 上起的是 cmd.exe：只 kill 壳进程会留下真正干活的
 * 孙进程（它继续写管道，任务也迟迟不结算）。所以 Windows 用 `taskkill /T /F`
 * 结束整棵进程树；其它平台直接 kill。
 * @param child - 子进程句柄。
 */
function terminate(child: SubprocessHandle): void {
  if (process.platform === 'win32' && child.pid !== undefined) {
    // 顺序很重要：先 taskkill /T 结束整棵树，失败才退回 kill 壳进程。
    // 反过来先 kill cmd.exe 会把孙进程变成孤儿，taskkill 就找不到那棵树了。
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], (error) => {
      if (error !== null) child.kill()
    })
    return
  }
  child.kill()
}

/**
 * 只要能 `prepare` 的沙箱面。
 *
 * 全局 `ctx.sandbox`（`SandboxService`）与 per-agent `agent.scopedSandbox`
 * （`AgentSandbox`）形状一致，这里用最小结构类型同时接住两者。
 */
interface JobSandbox {
  /**
   * 检查目录与命令。
   * @param request - 命令与目录。
   * @returns 放行后的命令与目录。
   */
  prepare(request: { readonly command: string; readonly cwd: string }): Promise<{ readonly command: string; readonly cwd: string }>
}

/**
 * 挂载后台任务服务与工具。
 *
 * row 里只调用这一个函数：`ctx.jobs` 缺席时先建本地注册表，再声明四个工具。
 * 启动任务与 `run_command` 同序：先审批（缺省拒绝）、再 sandbox prepare，拿不到
 * sandbox 时拒绝而不是裸跑；预检通过后才向注册表注册。
 * @param ctx - 拥有 tools 服务的 context。
 * @param options - 目录、审批、限制与注册表配置。
 * @returns 移除工具的 disposer；注册表随 context fiber 释放。
 */
export function mountJobTools(ctx: Context, options: JobToolOptions): () => void {
  const cwd = options.cwd
  const approval = options.approval ?? ctx.approval
  const timeoutMs = options.timeoutMs
  const jobs = ctx.get('jobs') ?? new JobsService(ctx, options)
  const disposers: Array<() => void> = []

  const start = async (command: string, agent?: Agent): Promise<JobView> => {
    if (typeof command !== 'string' || command.trim().length === 0) throw new Error('command must be non-empty')
    const allowed = options.approve !== undefined
      ? await options.approve({ command, cwd })
      : approval === undefined
        ? false
        : await approval.decide({ kind: 'command', command, cwd, tool: 'job_start' })
    if (!allowed) throw new Error('job start rejected by policy')
    // 与 run_command 同序：审批之后、spawn 之前过 sandbox。没有可问的 sandbox
    // 就等于没有命令护栏，直接拒绝而不是静默跳过。
    const sandbox: JobSandbox | undefined = agent?.scopedSandbox ?? options.sandbox ?? ctx.sandbox
    if (sandbox === undefined) {
      throw new Error('job rejected: no sandbox provider mounted; mount @new-harness/sandbox-local')
    }
    let preparedCommand = command
    let preparedCwd = cwd
    try {
      const prepared = await sandbox.prepare({ command, cwd })
      preparedCommand = prepared.command
      preparedCwd = prepared.cwd
    } catch (error) {
      throw new Error(`sandbox denied: ${error instanceof Error ? error.message : String(error)}`)
    }
    const subprocess = options.subprocess ?? ctx.subprocess
    if (subprocess === undefined) throw new Error('job tools require a subprocess provider')
    const label = command.replace(/\s+/g, ' ').trim().slice(0, 120)
    const owner = agent?.sessionId
    return await jobs.start({
      kind: 'shell',
      label,
      ...(owner === undefined ? {} : { owner }),
      tool: 'job_start',
      run: async (handle) => {
        const child = subprocess.spawn({ command: preparedCommand, cwd: preparedCwd, shell: true })
        let timedOut = false
        const timer = timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
            timedOut = true
            terminate(child)
          }, timeoutMs)
        handle.onCancel(() => {
          terminate(child)
        })
        child.stdout.on('data', (chunk: Buffer) => {
          handle.append('stdout', chunk.toString('utf8'))
        })
        child.stderr.on('data', (chunk: Buffer) => {
          handle.append('stderr', chunk.toString('utf8'))
        })
        const exit = await child.exited
        if (timer !== undefined) clearTimeout(timer)
        if (timedOut) {
          return { status: 'killed', exitCode: exit.code, detail: `timed out after ${timeoutMs}ms` }
        }
        if (exit.error !== undefined) {
          return { status: 'failed', exitCode: null, detail: String(exit.error) }
        }
        if (exit.signal !== null) {
          return { status: 'killed', exitCode: exit.code, detail: `stopped by signal ${exit.signal}` }
        }
        return { status: exit.code === 0 ? 'completed' : 'failed', exitCode: exit.code }
      },
    })
  }

  const ownerOf = (context: { readonly agent?: Agent }): string | undefined => context.agent?.sessionId

  const startTool: ToolDefinition = {
    name: 'job_start',
    description: 'Start a shell command as a background job owned by this session and return its id and status.',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string', description: 'Command line to run in the working directory.' } },
      required: ['command'],
      additionalProperties: false,
    },
    execute: async (input, context): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const command = (input as Record<string, unknown>).command
      if (typeof command !== 'string' || command.trim().length === 0) throw new Error('"command" must be a non-empty string')
      const job = await start(command, context.agent)
      return { content: JSON.stringify(job, null, 2) }
    },
  }

  const listTool: ToolDefinition = {
    name: 'job_list',
    description: 'List background jobs visible to this session: its own jobs plus unowned jobs.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: (_input, context): ToolResult => {
      return { content: JSON.stringify(jobs.list(ownerOf(context)), null, 2) }
    },
  }

  const outputTool: ToolDefinition = {
    name: 'job_output',
    description: 'Read a background job: without offset it returns output added since the previous read and advances the model cursor; with offset it re-reads retained output from an absolute byte offset without advancing it.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Job id from job_start or job_list.' },
        offset: { type: 'number', description: 'Absolute byte offset for a non-consuming re-read.' },
        tail: { type: 'number', description: 'Optional number of trailing characters of the returned text.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    execute: (input, context): ToolResult => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const value = input as Record<string, unknown>
      if (typeof value.id !== 'string') throw new Error('"id" must be a string')
      const offset = typeof value.offset === 'number' && Number.isInteger(value.offset) && value.offset >= 0
        ? value.offset
        : undefined
      const tail = typeof value.tail === 'number' && Number.isInteger(value.tail) && value.tail > 0
        ? value.tail
        : undefined
      const read = offset === undefined
        ? jobs.read(value.id, ownerOf(context))
        : jobs.readAt(value.id, ownerOf(context), offset)
      const text = tail === undefined ? read.output : read.output.slice(-tail)
      const job = read.job
      return {
        content: JSON.stringify({
          id: job.id,
          status: job.status,
          ...(job.exitCode === undefined ? {} : { exitCode: job.exitCode }),
          ...(job.detail === undefined ? {} : { detail: job.detail }),
          from: read.from,
          nextOffset: read.nextOffset,
          ...(read.lostBytes === 0 ? {} : { lostBytes: read.lostBytes }),
          output: text,
        }, null, 2),
      }
    },
  }

  const killTool: ToolDefinition = {
    name: 'job_kill',
    description: 'Cancel a running background job and wait until it settles.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Job id.' } },
      required: ['id'],
      additionalProperties: false,
    },
    execute: async (input, context): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const id = (input as Record<string, unknown>).id
      if (typeof id !== 'string') throw new Error('"id" must be a string')
      const job = await jobs.kill(id, ownerOf(context), 'cancelled by the model')
      return {
        content: JSON.stringify({
          id: job.id,
          status: job.status,
          ...(job.detail === undefined ? {} : { detail: job.detail }),
        }, null, 2),
      }
    },
  }

  for (const tool of [startTool, listTool, outputTool, killTool]) disposers.push(ctx.tools.declare(tool))
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `JobsService` 提供的后台任务注册表。 */
    jobs: JobsService
  }

  interface Events {
    /** 新任务注册；监听方可以立即展示运行中任务。 */
    'jobs/start'(job: JobView): void
    /** 任务结算；`job/end` 已先写进 owner 的 record。 */
    'jobs/settled'(job: JobView): void
  }
}
