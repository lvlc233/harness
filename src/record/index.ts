/**
 * 记录：一条只追加的事件流。
 *
 * 它不认识 agent、消息、模型，只认识"类型 + 数据 + 序号 + 时间"。
 * 持久化是外面给的，默认只在内存里；接哪种介质是扩展的事。
 */
import type { RecordId, Seq } from "../ids/index.ts"
import { seq } from "../ids/index.ts"
import { snapshotJsonValue } from "./json.ts"

export interface RecordEvent<TType extends string = string, TData = unknown> {
  readonly seq: Seq
  readonly time: number
  readonly type: TType
  readonly data: TData
}

export type EventMap = { [type: string]: unknown }

/** 落地存储的抽象：能读回一条记录，能追加，能刷。 */
export interface RecordPersistence {
  load(id: RecordId): readonly RecordEvent[] | undefined
  append(id: RecordId, events: readonly RecordEvent[]): void | Promise<void>
  flush?(id: RecordId): void | Promise<void>
}

/** 内存介质：测试与没有落盘要求的运行用。 */
export class MemoryRecordPersistence implements RecordPersistence {
  private readonly store = new Map<RecordId, readonly RecordEvent[]>()

  load(id: RecordId): readonly RecordEvent[] | undefined {
    return this.store.get(id)
  }

  append(id: RecordId, events: readonly RecordEvent[]): void {
    this.store.set(id, [...(this.store.get(id) ?? []), ...events])
  }
}

export class Record<TMap extends EventMap = EventMap> {
  private events: RecordEvent[] = []
  private queue: Promise<void> = Promise.resolve()
  private dirty = false

  constructor(
    readonly id: RecordId,
    private readonly persistence?: RecordPersistence,
  ) {
    const loaded = persistence?.load(id)
    if (loaded) this.events = [...loaded]
  }

  /** 当前事件数，也就是下一个事件的序号。 */
  get seq(): number {
    return this.events.length
  }

  get length(): number {
    return this.events.length
  }

  append<K extends keyof TMap & string>(type: K, data: TMap[K]): RecordEvent<K, TMap[K]>
  append(type: string, data: unknown): RecordEvent
  append(type: string, data: unknown): RecordEvent {
    const event: RecordEvent = Object.freeze({
      seq: seq(this.events.length),
      time: Date.now(),
      type,
      data: snapshotJsonValue(data),
    })
    this.events.push(event)
    this.enqueue([event])
    return event
  }

  /** 按序号读，[from, toExclusive)。 */
  read(from = 0, toExclusive = this.events.length): readonly RecordEvent[] {
    return this.events.slice(from, toExclusive)
  }

  at(position: number): RecordEvent | undefined {
    return this.events[position]
  }

  snapshot(): readonly RecordEvent[] {
    return [...this.events]
  }

  /** 复制前 count 条，用于 fork；纯复制，不带会话语义。 */
  copyPrefix(count: number): readonly RecordEvent[] {
    if (count < 0 || count > this.events.length) {
      throw new RangeError(`前缀长度越界：${count}（共 ${this.events.length} 条）`)
    }
    return this.events.slice(0, count)
  }

  /** 把别处的事件装进来；序号保持原样，调用方负责保证连续。 */
  load(events: readonly RecordEvent[]): void {
    if (events.length === 0) return
    for (const [index, event] of events.entries()) {
      if (event.seq !== this.events.length + index) {
        throw new Error(`装入的事件序号不连续：期望 ${this.events.length + index}，实际 ${event.seq}`)
      }
    }
    this.events.push(...events)
    this.enqueue([...events])
  }

  async flush(): Promise<void> {
    await this.queue
    if (this.dirty) {
      this.dirty = false
      await this.persistence?.flush?.(this.id)
    }
  }

  private enqueue(events: readonly RecordEvent[]): void {
    if (!this.persistence) return
    this.dirty = true
    const result = this.persistence.append(this.id, events)
    if (result instanceof Promise) {
      this.queue = this.queue.then(() => result)
    }
  }
}
