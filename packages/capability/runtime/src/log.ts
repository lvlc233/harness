/**
 * capability record 的 append-only JSONL 日志与单写者锁。
 *
 * 文件是 `<home>/records/capabilities.jsonl`：第一行是格式 header，之后一行一个
 * record 事件。日志只追加；读的时候校验 seq 密排与 JSON 完整，末尾半行按仓库的
 * 恢复规则原子截掉并落盘，中间损坏直接报错。一个 home 只允许一个写者：锁文件
 * `<home>/records/capabilities.lock` 里写持有进程 pid，进程还活着时第二个 daemon
 * 启动即失败。
 *
 * 事件形状由 record 层负责（无损 JSON、替换事件白名单），capability 语义由
 * {@link foldCapabilityEvents} 负责。本模块只负责「一条日志」。
 *
 * @module @new-harness/capability-runtime/log
 */

import { mkdir, open, readFile, stat, truncate, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { brandString } from '@new-harness/brand'
import { writeFileAtomic } from '@new-harness/atomic-write'
import { Context } from 'cordis'
import { RecordPoisonedError, RecordStore } from '@new-harness/record'
import type { Durability, RecordEvent, RecordEventMap, RecordId } from '@new-harness/record'
import { CAPABILITY_EVENT_TYPES } from './events.ts'
import type { CapabilityEventType } from './events.ts'

/** 当前日志格式版本。 */
export const CAPABILITY_LOG_VERSION = 1

/** capability record 的固定 record id。 */
export const CAPABILITY_RECORD_ID = 'capabilities'

/** 日志文件第一行。 */
interface CapabilityLogHeader {
  /** 文件格式标记。 */
  readonly format: 'new-harness.records'
  /** 格式版本。 */
  readonly version: typeof CAPABILITY_LOG_VERSION
  /** 这条 record 的 id。 */
  readonly recordId: typeof CAPABILITY_RECORD_ID
}

/** 打开日志的选项。 */
export interface CapabilityRecordLogOptions {
  /** harness home；日志写进 `<home>/records/`。 */
  readonly home: string
}

/**
 * 序列化 header 与事件。
 * @param events - 事件。
 * @returns 文件文本。
 */
function serialize(events: readonly RecordEvent[]): string {
  const header: CapabilityLogHeader = {
    format: 'new-harness.records',
    version: CAPABILITY_LOG_VERSION,
    recordId: CAPABILITY_RECORD_ID,
  }
  return [JSON.stringify(header), ...events.map((event) => JSON.stringify(event))].join('\n') + '\n'
}

/**
 * 判断进程是否还活着。
 * @param pid - 进程 id。
 * @returns 存活时为 true。
 */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * 拿一个 home 的单写者锁。
 *
 * 锁文件里是 pid；持有者还活着就拒绝，持有者已经退出才接管。刚创建、还没写
 * pid 的文件不是陈旧锁，短暂重试而不是抢走。
 * @param lockPath - 锁文件路径。
 * @returns 拿锁后写入的句柄（已关闭）。
 */
async function acquireWriterLock(lockPath: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    let handle: FileHandle | undefined
    try {
      handle = await open(lockPath, 'wx')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const raw = await readFile(lockPath, 'utf8').catch(() => '')
      const pid = Number(raw.trim())
      if (!Number.isInteger(pid) || pid <= 0) {
        await new Promise((resolve) => setTimeout(resolve, 20))
        continue
      }
      if (isAlive(pid)) {
        throw new Error(`another capability record daemon owns this home (${lockPath}, pid ${pid})`)
      }
      await unlink(lockPath).catch(() => {})
      continue
    }
    try {
      await handle.writeFile(String(process.pid), 'utf8')
    } finally {
      await handle.close()
    }
    return
  }
  throw new Error(`could not acquire the capability record writer lock at ${lockPath}`)
}

/** 一个日志文件的已提交长度。 */
interface CommitState {
  /**
   * 已确认的字节长度。
   *
   * 前 `committedLength` 字节是完整行且以换行结尾。写入失败时截回这里，这一行就
   * 要么完整可见、要么完全不可见。
   */
  committedLength: number
}

/**
 * 原子追加一行：成功才推进已提交长度，失败截回。
 * @param file - 日志文件。
 * @param state - 该文件的已提交长度。
 * @param event - 待提交的事件。
 */
async function commitLine(file: string, state: CommitState, event: RecordEvent): Promise<void> {
  const line = `${JSON.stringify(event)}\n`
  const bytes = Buffer.byteLength(line, 'utf8')
  const fail = (error: unknown): Error => new Error(
    `capability record event ${event.seq} was not committed: `
      + (error instanceof Error ? error.message : String(error)),
    { cause: error },
  )
  let handle: FileHandle
  try {
    handle = await open(file, 'a')
  } catch (error) {
    // 打开就失败：一个字节都没写，文件没变，不需要回退。
    throw fail(error)
  }
  try {
    // 自己循环补短写：write 可能只写一部分而不报错，留下的半行会与下一行粘在一起。
    const buffer = Buffer.from(line, 'utf8')
    let offset = 0
    while (offset < buffer.length) {
      const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset)
      offset += bytesWritten
    }
    await handle.close()
    state.committedLength += bytes
  } catch (error) {
    // 截回已提交长度；截断也失败时文件状态未知，record 进入 poisoned 终态。
    try {
      await truncate(file, state.committedLength)
    } catch (rollbackError) {
      throw new RecordPoisonedError(brandString<RecordId>(CAPABILITY_RECORD_ID), { cause: rollbackError })
    }
    throw fail(error)
  }
}

/**
 * capability record 的日志。
 *
 * 同一实例内的写操作串行；跨进程并发由锁挡住。
 */
export class CapabilityRecordLog {
  /** harness home。 */
  readonly home: string
  /** 日志文件路径。 */
  readonly file: string
  private readonly lockFile: string
  private readonly ctx: Context
  private readonly record: ReturnType<RecordStore['restore']>
  private closed = false

  /**
   * @param home - harness home。
   * @param ctx - 承载 record 注册表的 context。
   * @param record - 恢复出来的 capability record。
   */
  private constructor(
    home: string,
    ctx: Context,
    record: ReturnType<RecordStore['restore']>,
  ) {
    this.home = home
    this.file = join(home, 'records', 'capabilities.jsonl')
    this.lockFile = join(home, 'records', 'capabilities.lock')
    this.ctx = ctx
    this.record = record
  }

  /**
   * 打开（或创建）一个 home 的 capability 日志。
   *
   * 坏 header、坏事件、断在中间的 JSON 直接报错；只有末尾半行会被原子修复。
   * @param options - home。
   * @returns 已恢复、已拿锁的日志。
   */
  static async open(options: CapabilityRecordLogOptions): Promise<CapabilityRecordLog> {
    const dir = join(options.home, 'records')
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'capabilities.jsonl')
    const lockFile = join(dir, 'capabilities.lock')
    await acquireWriterLock(lockFile)
    try {
      let text: string | undefined
      try {
        text = await readFile(file, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      const events: RecordEvent[] = []
      let truncated = false
      // 只有「没写完的最后一行」才允许被当成崩溃残留；完整写完的一行 JSON
      // 解析失败是损坏，不是半行。
      const endsWithNewline = text === undefined || text.endsWith('\n')
      if (text !== undefined) {
        const lines = text.split('\n').filter((line) => line.trim().length > 0)
        const first = lines.shift()
        if (first === undefined) throw new Error(`capability record "${file}" is empty`)
        let header: CapabilityLogHeader
        try {
          header = JSON.parse(first) as CapabilityLogHeader
        } catch (error) {
          throw new Error(`capability record "${file}" has an unreadable header: ${String(error)}`)
        }
        if (header.format !== 'new-harness.records' || header.recordId !== CAPABILITY_RECORD_ID) {
          throw new Error(`capability record "${file}" has an unsupported header`)
        }
        if (header.version !== CAPABILITY_LOG_VERSION) {
          throw new Error(
            `capability record "${file}" has version ${String(header.version)}; `
              + `this build reads version ${CAPABILITY_LOG_VERSION} and does not migrate`,
          )
        }
        for (const [index, line] of lines.entries()) {
          try {
            events.push(JSON.parse(line) as RecordEvent)
          } catch (error) {
            // 只忽略崩溃留下的末尾半行（文件没有以换行结尾）；中间或完整行损坏直接报错。
            if (index === lines.length - 1 && !endsWithNewline) {
              truncated = true
              break
            }
            throw new Error(`capability record "${file}" is corrupt at event ${index}: ${String(error)}`)
          }
        }
      }
      for (const [index, event] of events.entries()) {
        if (event.seq !== index || typeof event.type !== 'string') {
          throw new Error(`capability record "${file}" has an invalid event at seq ${index}`)
        }
        if (!(CAPABILITY_EVENT_TYPES as readonly string[]).includes(event.type)) {
          throw new Error(`capability record "${file}" has a non-capability event "${event.type}" at seq ${index}`)
        }
      }
      if (text === undefined || truncated || events.length === 0 || !endsWithNewline) {
        // 新建、修复半行、或只有 header：写一份完整文本，保证文件从完整行开始。
        await writeFileAtomic(file, serialize(events), { permissions: 0o644 })
      }
      const ctx = new Context()
      const store = new RecordStore(ctx)
      // 已确认长度取重写之后的实际大小：截断重写会重新序列化，字节数可能变。
      const state: CommitState = { committedLength: (await stat(file)).size }
      const durability: Durability = { kind: 'durable', commit: (event) => commitLine(file, state, event) }
      const record = store.restore(brandString<RecordId>(CAPABILITY_RECORD_ID), events, durability)
      return new CapabilityRecordLog(options.home, ctx, record)
    } catch (error) {
      try {
        await unlink(lockFile)
      } catch (unlockError) {
        throw new AggregateError([error, unlockError], 'capability log open and lock release failed', { cause: error })
      }
      throw error
    }
  }

  /**
   * 全部已提交事件。
   * @returns 冻结数组。
   */
  events(): readonly RecordEvent[] {
    return this.record.events()
  }

  /**
   * 追加一个 capability 事件。
   *
   * 提交点只有一个：这一行写入成功之后事件才进入日志。写入失败时文件截回已提交
   * 长度、事件从未存在，调用方拿到错误；调用方因此必须 `await`。
   * @param type - capability 事件类型。
   * @param data - 事件负载。
   * @returns 已提交事件。
   */
  async append<T extends CapabilityEventType>(type: T, data: RecordEventMap[T]): Promise<RecordEvent<T>> {
    if (this.closed) throw new Error('capability record log is closed')
    return await this.record.append(type, data)
  }

  /**
   * 等待全部在途提交完成。
   *
   * 提交点已经在 `append()` 上：写失败当场 reject，没有滞后失败可汇报。
   * @returns 在途提交完成时 resolve。
   */
  async flush(): Promise<void> {
    // 提交由 record 的串行队列串行化，append 的 await 已经保证在途写入完成。
  }

  /**
   * 关闭日志：落盘、放开单写者锁、释放 record。
   * @returns 关闭完成。
   */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    // 各项资源都要释放，清理失败不能掩盖更早的错误。
    const failures: unknown[] = []
    for (const release of [
      () => this.flush(),
      () => unlink(this.lockFile),
      () => this.record.detach(),
      () => this.ctx.fiber.dispose(),
    ]) {
      try {
        await release()
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) {
      throw new AggregateError(failures, 'capability log close failed', { cause: failures[0] })
    }
  }
}
