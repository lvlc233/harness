/**
 * Append-only record log: lossless-JSON event validation, derived model
 * history, and forks. The service that owns instances lives in `index.ts`;
 * this module owns one log and nothing else.
 *
 * @module @harness/record
 */

import type { RecordStore } from './index.ts'
import type {
  AppendOptions,
  Message,
  MessageProjection,
  RecordEvent,
  RecordEventMap,
  RecordEventType,
  RecordId,
  RecordMeta,
  RecordSeq,
} from './types.ts'

declare module 'cordis' {
  interface Events {
    /**
     * One event was appended to a record.
     * @mode emit
     * @param record - the record the event belongs to.
     * @param event - the committed event.
     */
    'record/append'(record: Record, event: RecordEvent): void
  }
}

/** Reject one value that cannot round-trip through JSON losslessly. */
function reject(path: string, reason: string): never {
  throw new Error(`record event data is not lossless JSON at ${path}: ${reason}`)
}

/**
 * Deep-copy one JSON value, rejecting everything JSON would silently change.
 * @param value - candidate payload value.
 * @param path - dotted path used in error messages.
 * @param seen - objects on the current path, for cycle detection.
 * @returns an immutable copy of the value.
 */
function snapshot(value: unknown, path: string, seen: Set<object>): unknown {
  if (value === null) return null
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value
    case 'number':
      if (!Number.isFinite(value)) reject(path, 'non-finite number')
      return value
    case 'object':
      break
    default:
      reject(path, `unsupported ${typeof value}`)
  }
  if (seen.has(value)) reject(path, 'cycle')
  seen.add(value)
  if (Array.isArray(value)) {
    const copy: unknown[] = []
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) reject(`${path}[${index}]`, 'sparse array hole')
      copy.push(snapshot(value[index], `${path}[${index}]`, seen))
    }
    seen.delete(value)
    return Object.freeze(copy)
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    reject(path, 'non-plain object')
  }
  const copy: { [key: string]: unknown } = {}
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) reject(`${path}.${key}`, 'undefined value')
    copy[key] = snapshot(entry, `${path}.${key}`, seen)
  }
  seen.delete(value)
  return Object.freeze(copy)
}

/** Derive the built-in message for one event type. */
function builtinMessage(event: RecordEvent): Message | undefined {
  switch (event.type) {
    case 'user/message':
      return { role: 'user', content: String((event.data as { content: string }).content) }
    case 'assistant/message':
      return { role: 'assistant', content: String((event.data as { content: string }).content) }
    case 'tool/result': {
      const data = event.data as { callId: string; content: string }
      return { role: 'tool', callId: String(data.callId), content: String(data.content) }
    }
    default:
      return undefined
  }
}

/** One append-only log of validated events, owned by one {@link RecordStore}. */
export class Record {
  /** Stable identity of this record. */
  readonly id: RecordId
  /** Provenance, for forks. */
  readonly meta: RecordMeta

  private readonly store: RecordStore
  private readonly log: RecordEvent[] = []
  private readonly hidden: Array<{ readonly startSeq: RecordSeq; readonly endSeq: RecordSeq }> = []

  /**
   * Build a record from a seed prefix.
   * @param store - the store that owns this record and its projections.
   * @param id - stable identity.
   * @param seed - already validated events to adopt, in seq order.
   * @param meta - fork provenance, when the record is a fork.
   */
  constructor(store: RecordStore, id: RecordId, seed: readonly RecordEvent[] = [], meta: RecordMeta = {}) {
    this.store = store
    this.id = id
    this.meta = Object.freeze({ ...meta })
    for (const event of seed) this.log.push(event)
  }

  /** Number of committed events; also the next seq. */
  get seq(): number {
    return this.log.length
  }

  /**
   * Snapshot of every committed event, in seq order.
   * @returns a frozen array; later appends do not affect it.
   */
  events(): readonly RecordEvent[] {
    return Object.freeze([...this.log])
  }

  /**
   * Read one committed event.
   * @param seq - the event position.
   * @returns the event, or undefined when no event has that seq.
   */
  eventAt(seq: RecordSeq): RecordEvent | undefined {
    return this.log[seq]
  }

  /**
   * Commit one event after validating its payload.
   * @param type - declared event type.
   * @param data - payload, which must round-trip through JSON losslessly.
   * @param options - optional surface replacement for derived history.
   * @returns the committed event.
   */
  append<T extends RecordEventType>(type: T, data: RecordEventMap[T], options: AppendOptions = {}): RecordEvent<T> {
    if (options.surface === 'replace') {
      const { startSeq, endSeq } = options
      if (startSeq === undefined || endSeq === undefined) {
        throw new Error('replace needs both startSeq and endSeq')
      }
      if (!Number.isInteger(startSeq) || !Number.isInteger(endSeq)) {
        throw new Error('replace bounds must be integers')
      }
      if (startSeq < 0 || endSeq < startSeq || endSeq >= this.log.length) {
        throw new Error(`replace range ${startSeq}..${endSeq} is outside the committed log`)
      }
      this.hidden.push({ startSeq, endSeq })
    }
    const event = Object.freeze({
      seq: this.log.length,
      time: Date.now(),
      type,
      data: snapshot(data, 'data', new Set()) as RecordEventMap[T],
    }) as RecordEvent<T>
    this.log.push(event)
    this.store.publishAppend(this, event)
    return event
  }

  /**
   * Derive the model history from the log and the store's projection table.
   * @returns immutable messages in seq order, with replaced ranges hidden.
   */
  deriveMessages(): readonly Message[] {
    const messages: Message[] = []
    for (const event of this.log) {
      if (this.isHidden(event.seq)) continue
      const projection: MessageProjection | undefined =
        this.store.projectionFor(event.type) ?? builtinMessage
      const message = projection(event)
      if (message !== undefined) messages.push(Object.freeze(message))
    }
    return Object.freeze(messages)
  }

  /**
   * Fork this record at an inclusive boundary.
   * @param boundary - last inherited seq; defaults to the latest event.
   * @returns an independent record copying the prefix.
   */
  fork(boundary: RecordSeq = this.log.length - 1): Record {
    if (this.log.length === 0) {
      if (boundary !== -1 && boundary !== 0) {
        throw new Error(`fork boundary ${boundary} is outside the committed log`)
      }
      return this.store.spawn([], { forkedFrom: this.id, inheritedEventCount: 0 })
    }
    if (!Number.isInteger(boundary) || boundary < 0 || boundary >= this.log.length) {
      throw new Error(`fork boundary ${boundary} is outside the committed log`)
    }
    const prefix = this.log.slice(0, boundary + 1)
    return this.store.spawn(prefix, { forkedFrom: this.id, inheritedEventCount: prefix.length })
  }

  /** Whether a seq falls inside a replaced range. */
  private isHidden(seq: RecordSeq): boolean {
    return this.hidden.some((range) => seq >= range.startSeq && seq <= range.endSeq)
  }
}
