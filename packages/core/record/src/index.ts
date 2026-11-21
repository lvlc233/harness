/**
 * Record service (`ctx.records`): owns live records and the shared projection
 * table. One record's log behavior lives in `record.ts`; this module provides
 * lookup, creation, forks, and event publication.
 *
 * @module @harness/record
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'
import { Record } from './record.ts'
import type {
  MessageProjection,
  RecordEvent,
  RecordEventType,
  RecordId,
  RecordMeta,
} from './types.ts'

export * from './types.ts'
export { Record } from './record.ts'

/** Registry of live records and the projections shared by all of them. */
export class RecordStore extends Service {
  private records = new Map<RecordId, Record>()
  private projections = new Map<RecordEventType, MessageProjection>()
  private counter = 0

  /**
   * Provide the `records` service on this context.
   * @param ctx - the context that owns the service.
   */
  constructor(ctx: Context) {
    super(ctx, 'records')
  }

  /**
   * Create one empty record.
   * @param id - explicit identity, or an auto-generated `record-<n>`.
   * @returns the new record.
   */
  create(id?: RecordId): Record {
    const recordId = id ?? `record-${++this.counter}`
    if (this.records.has(recordId)) {
      throw new Error(`record "${recordId}" already exists`)
    }
    const record = new Record(this, recordId)
    this.records.set(recordId, record)
    return record
  }

  /**
   * Look up one live record.
   * @param id - the record identity.
   * @returns the record, or undefined when it was never created or was removed.
   */
  get(id: RecordId): Record | undefined {
    return this.records.get(id)
  }

  /**
   * Every live record, in creation order.
   * @returns a frozen array; mutating it does not affect the registry.
   */
  list(): readonly Record[] {
    return Object.freeze([...this.records.values()])
  }

  /**
   * Forget one record. Its event log is not touched.
   * @param id - the record identity.
   */
  remove(id: RecordId): void {
    this.records.delete(id)
  }

  /**
   * Register the projection used for one event type.
   * @param type - the declared event type.
   * @param projection - maps one event to a model message or undefined.
   * @returns a disposer restoring the previous projection.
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
   * Adopt a seeded record under a fresh identity; backs {@link Record.fork}.
   * @param seed - the already validated prefix to copy.
   * @param meta - fork provenance.
   * @returns the adopted record.
   */
  spawn(seed: readonly RecordEvent[], meta: RecordMeta): Record {
    const id = `record-${++this.counter}`
    const record = new Record(this, id, seed, meta)
    this.records.set(id, record)
    return record
  }

  /**
   * Look up the registered projection for one event type.
   * @param type - the declared event type.
   * @returns the projection, or undefined when the type has no override.
   */
  projectionFor(type: RecordEventType): MessageProjection | undefined {
    return this.projections.get(type)
  }

  /**
   * Publish one committed event to listeners. Called by {@link Record.append}.
   * @param record - the record the event belongs to.
   * @param event - the committed event.
   */
  publishAppend(record: Record, event: RecordEvent): void {
    this.ctx.emit('record/append', record, event)
  }
}

declare module 'cordis' {
  interface Context {
    /** The record registry provided by the `RecordStore` service. */
    records: RecordStore
  }
}

export default RecordStore
