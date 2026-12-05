/**
 * Record service（`ctx.records`）：拥有活跃 record 与共享的 projection 表。
 * 单条 record 的日志行为在 `record.ts`；本模块提供查找、创建、fork
 * 与 event 发布。
 *
 * @module @new-harness/record
 */

import { brandString } from '@new-harness/brand'
import type { AttachmentService } from '@new-harness/attachment'
import { Service } from 'cordis'
import type { Context } from 'cordis'
import { Record, assertRestoredEventData } from './record.ts'
import type {
  HiddenRange,
  MessageProjection,
  RecordEvent,
  RecordEventType,
  RecordId,
  RecordMeta,
} from './types.ts'

export * from './types.ts'
export { Record, assertMessageEventData, assertRestoredEventData, repairDanglingToolCalls } from './record.ts'

/** 活跃 record 的注册表，以及所有 record 共享的 projection。 */
export class RecordStore extends Service {
  private records = new Map<RecordId, Record>()
  private projections = new Map<RecordEventType, MessageProjection>()
  private counter = 0

  /**
   * 在本 context 上提供 `records` service。
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'records')
  }

  /**
   * 创建一个空 record。
   * @param id - 显式标识；缺省时自动生成 `record-<n>`。
   * @returns 新 record。
   */
  create(id?: RecordId): Record {
    const recordId = id ?? brandString<RecordId>(`record-${++this.counter}`)
    if (this.records.has(recordId)) {
      throw new Error(`record "${recordId}" already exists`)
    }
    const record = new Record(this, recordId)
    this.records.set(recordId, record)
    return record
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
   * 为某个 event 类型注册要使用的 projection。
   * @param type - 声明的 event 类型。
   * @param projection - 把一个 event 映射为模型消息或 undefined。
   * @returns 恢复先前 projection 的 disposer。
   */
  registerProjection(type: RecordEventType, projection: MessageProjection): () => void {
    const previous = this.projections.get(type)
    this.projections.set(type, projection)
    return () => {
      if (this.projections.get(type) !== projection) return
      if (previous === undefined) this.projections.delete(type)
      else this.projections.set(type, previous)
    }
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
   * @param meta - 恢复出的 record 元信息。
   * @param hidden - 已隐藏的区间。
   * @returns 恢复出的 record。
   */
  restore(
    id: RecordId,
    events: readonly RecordEvent[],
    meta: RecordMeta = {},
    hidden: readonly HiddenRange[] = [],
  ): Record {
    if (this.records.has(id)) {
      throw new Error(`record "${id}" already exists`)
    }
    assertRestoredEventData(events)
    const record = new Record(this, id, events, meta, hidden)
    this.records.set(id, record)
    return record
  }

  /**
   * 以新标识接管一条带种子的 record；支撑 {@link Record.fork}。
   *
   * id 由计数器生成，跳过已被显式创建占用的编号，避免静默覆盖。
   * @param seed - 要复制的、已校验的前缀。
   * @param meta - fork 来源信息。
   * @param hidden - 随前缀继承的隐藏区间。
   * @returns 被接管的 record。
   */
  spawn(
    seed: readonly RecordEvent[],
    meta: RecordMeta,
    hidden: readonly HiddenRange[] = [],
  ): Record {
    let id: RecordId
    do {
      this.counter += 1
      id = brandString<RecordId>(`record-${this.counter}`)
    } while (this.records.has(id))
    const record = new Record(this, id, seed, meta, hidden)
    this.records.set(id, record)
    return record
  }

  /**
   * 查找某个 event 类型注册的 projection。
   * @param type - 声明的 event 类型。
   * @returns 该 projection；该类型没有覆盖时为 undefined。
   */
  projectionFor(type: RecordEventType): MessageProjection | undefined {
    return this.projections.get(type)
  }

  /**
   * 把已提交的 event 发布给监听者。由 {@link Record.append} 调用。
   * @param record - event 所属的 record。
   * @param event - 已提交的 event。
   */
  publishAppend(record: Record, event: RecordEvent): void {
    this.ctx.emit('record/append', record, event)
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `RecordStore` service 提供的 record 注册表。 */
    records: RecordStore
  }
}

export default RecordStore
