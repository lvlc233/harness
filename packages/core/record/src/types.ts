/**
 * Public vocabulary of the record layer: identities, the merge-extensible
 * event map, model messages, and the projection contract. Shapes only;
 * behavior lives in `record.ts`, and the service in `index.ts`.
 *
 * @module @harness/record/types
 */

/** Stable identity of one record. */
export type RecordId = string

/** Zero-based position of one committed event. */
export type RecordSeq = number

/** One model-visible message derived from the log. */
export type Message =
  | { readonly role: 'user'; readonly content: string }
  | { readonly role: 'assistant'; readonly content: string }
  | { readonly role: 'tool'; readonly callId: string; readonly content: string }

/** Merge-extensible table of log event types. */
export interface RecordEventMap {
  /** One user prompt. */
  'user/message': { content: string }
  /** One assistant reply. */
  'assistant/message': { content: string }
  /** One tool result, tied to the call it answers. */
  'tool/result': { callId: string; content: string }
}

/** Every event type declared in {@link RecordEventMap}. */
export type RecordEventType = keyof RecordEventMap

/** One committed, immutable log event. */
export interface RecordEvent<T extends RecordEventType = RecordEventType> {
  readonly seq: RecordSeq
  /** Epoch milliseconds recorded when the event was committed. */
  readonly time: number
  readonly type: T
  readonly data: RecordEventMap[T]
}

/** Maps one event to its model message; `undefined` keeps it out of history. */
export type MessageProjection = (event: RecordEvent) => Message | undefined

/** Append-time surface control for the derived model history. */
export interface AppendOptions {
  /** `replace` hides `startSeq..endSeq` from derived history without deleting it. */
  readonly surface?: 'append' | 'replace'
  /** First hidden event, inclusive; required for `replace`. */
  readonly startSeq?: RecordSeq
  /** Last hidden event, inclusive; required for `replace`. */
  readonly endSeq?: RecordSeq
}

/** Provenance carried by a forked record. */
export interface RecordMeta {
  /** Source record a fork copied its prefix from. */
  readonly forkedFrom?: RecordId
  /** Number of copied events inherited from the source. */
  readonly inheritedEventCount?: number
}
