/**
 * Record service（`ctx.records`）：拥有活跃 record。单条 record 的日志行为在
 * `record.ts`；本模块提供查找、创建、fork 与 event 发布。
 *
 * @module @new-harness/record
 */

import { brandString } from '@new-harness/brand'
import type { AttachmentService } from '@new-harness/attachment'
import { Service } from 'cordis'
import type { Context } from 'cordis'
import { Record, assertRestoredEventData } from './record.ts'
import type { Durability } from './record.ts'
import type {
  RecordEvent,
  RecordId,
  RecordMeta,
} from './types.ts'

export * from './types.ts'
export {
  Record,
  RecordPoisonedError,
  assertMessageEventData,
  assertRestoredEventData,
  deriveMessageEntries,
  deriveMessagesFromEvents,
  repairDanglingToolCalls,
} from './record.ts'
export type { Durability } from './record.ts'

/** 活跃 record 的注册表。 */
export class RecordStore extends Service {
  private records = new Map<RecordId, Record>()
  private counter = 0
  private listenerFailures = 0

  /**
   * 在本 context 上提供 `records` service。
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'records')
  }

  /**
   * 创建一个空 record。
   * @param durability - 持久化契约；必填。
   * @param id - 显式标识；缺省时自动生成 `record-<n>`。
   * @returns 新 record。
   */
  create(durability: Durability, id?: RecordId): Record {
    const recordId = id ?? brandString<RecordId>(`record-${++this.counter}`)
    if (this.records.has(recordId)) {
      throw new Error(`record "${recordId}" already exists`)
    }
    const record = new Record(this, recordId, durability)
    this.records.set(recordId, record)
    return record
  }

  /**
   * `record/append` 监听者累计抛错的次数。
   *
   * 通知失败不改变提交结果，但也不静默：每次都会发 `record/append-listener-failed`，
   * 这个计数让「有没有监听者坏掉」在事后查得到。
   */
  get appendListenerFailures(): number {
    return this.listenerFailures
  }

  /**
   * 查找一条活跃 record。
   * @param id - record 标识。
   * @returns 该 record；从未创建或已被移除时为 undefined。
   */
  get(id: RecordId): Record | undefined {
    return this.records.get(id)
  }

  /**
   * 全部活跃 record，按创建顺序。
   * @returns 冻结数组；修改它不影响注册表。
   */
  list(): readonly Record[] {
    return Object.freeze([...this.records.values()])
  }

  /**
   * 忘掉一条 record：从注册表移除，并阻止它继续 append。
   *
   * 已提交的 event 日志仍可读取；再次 append 会抛错，也不会再发布 `record/append`。
   * @param id - record 标识。
   */
  remove(id: RecordId): void {
    const record = this.records.get(id)
    if (record === undefined) return
    this.records.delete(id)
    record.detach()
  }

  /**
   * 把一条已经存在的 record 登记进本注册表。
   *
   * 写权交接用：会话的 record 换持有者时，record 实例带着已提交的日志过去，
   * 由 {@link Record.rebind} 把它的 store 与提交端口一并换掉。登记进来的 record
   * 从此能按 id 在本 context 里查到；它自己的 store 引用必须已经指向这里，
   * 否则 `record/append` 会发给旧 context 的监听者。
   * @param record - 要登记的 record。
   */
  adopt(record: Record): void {
    if (this.records.has(record.id)) {
      throw new Error(`record "${record.id}" already exists`)
    }
    this.records.set(record.id, record)
  }

  /**
   * 只从注册表里忘掉一条 record，不阻止它继续追加。
   *
   * 写权交接用：record 换持有者之后旧注册表不再列出它，但它本身仍然活着（现在
   * 属于另一个 store）。`remove()` 会 detach，交接不能用它——那会把一条正在被
   * 新持有者写的 record 变成拒绝追加。
   * @param record - 要忘掉的 record；注册表里同 id 是另一条实例时不动。
   */
  forget(record: Record): void {
    if (this.records.get(record.id) !== record) return
    this.records.delete(record.id)
  }

  /**
   * 读取当前挂载的附件服务；没有 provider 时返回 undefined。
   *
   * 用 `ctx.get()` 而不是 `static inject`：附件是可选能力，纯文本会话不需要
   * 它，缺失时只有真的写入内联图片才报错。
   * @returns 附件服务；未挂载时为 undefined。
   */
  attachments(): AttachmentService | undefined {
    return this.ctx.get('attachments')
  }

  /**
   * 以已有事件在指定 id 下恢复一条 record；持久化恢复使用。
   *
   * 与 {@link spawn} 不同，id 由调用方给定，事件按原 seq 接管，不重新追加。
   * 消息事件的内容形状在这里校验：旧的内联块、缺 content 或缺 callId 的日志
   * 直接报错，不进入派生历史。
   * @param id - 要恢复的 record id。
   * @param events - 待接管的事件，按 seq 顺序。
   * @param durability - 持久化契约；必填。
   * @param meta - 恢复出的 record 元信息。
   * @returns 恢复出的 record。
   */
  restore(
    id: RecordId,
    events: readonly RecordEvent[],
    durability: Durability,
    meta: RecordMeta = {},
  ): Record {
    if (this.records.has(id)) {
      throw new Error(`record "${id}" already exists`)
    }
    assertRestoredEventData(events)
    const record = new Record(this, id, durability, events, meta)
    this.records.set(id, record)
    return record
  }

  /**
   * 以新标识接管一条带种子的 record；支撑 {@link Record.fork}。
   *
   * id 由计数器生成，跳过已被显式创建占用的编号，避免静默覆盖。
   * @param seed - 要复制的、已校验的前缀。
   * @param meta - fork 来源信息。
   * @param durability - 新 record 的持久化契约；必填。
   * @returns 被接管的 record。
   */
  spawn(seed: readonly RecordEvent[], meta: RecordMeta, durability: Durability): Record {
    let id: RecordId
    do {
      this.counter += 1
      id = brandString<RecordId>(`record-${this.counter}`)
    } while (this.records.has(id))
    const record = new Record(this, id, durability, seed, meta)
    this.records.set(id, record)
    return record
  }

  /**
   * 把已提交的 event 发布给监听者。由 {@link Record.append} 在提交之后调用。
   *
   * 通知不是提交：逐个监听者隔离派发（`ctx.emit` 会在第一个抛错的监听者处中断，
   * 后面的收不到），失败只发 `record/append-listener-failed` 并计数，不让
   * `append` 拒绝——事件此时已经在文件与内存里，让调用方以为它不存在会把一个
   * 真实的事实变成谎言。
   * @param record - event 所属的 record。
   * @param event - 已提交的 event。
   */
  async publishAppend(record: Record, event: RecordEvent): Promise<void> {
    try {
      await this.ctx.parallel('record/append', record, event)
    } catch (error) {
      this.listenerFailures += 1
      try {
        this.ctx.emit('record/append-listener-failed', record, event, error)
      } catch {
        // 错误事件的监听者自己抛错时不再递归上报；计数已经留下痕迹。
      }
    }
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `RecordStore` service 提供的 record 注册表。 */
    records: RecordStore
  }
}

export default RecordStore
