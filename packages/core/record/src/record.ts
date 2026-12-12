/**
 * 只追加的 record 日志：无损 JSON 的 event 校验、派生的模型历史，
 * 以及 fork。拥有实例的 service 在 `index.ts`；本模块只负责一条日志，
 * 不承担别的职责。
 *
 * @module @new-harness/record
 */

import type { RecordStore } from './index.ts'
import type { FileAttachmentRef, ImageAttachmentRef } from '@new-harness/attachment'
import { REPLACEMENT_EVENT_TYPES } from './types.ts'
import type {
  Message,
  MessageBlock,
  RecordEvent,
  RecordEventMap,
  RecordEventType,
  RecordId,
  RecordMeta,
  RecordSeq,
  AssistantToolCall,
  CallId,
  RepairedToolCall,
  UserMessageBlockInput,
  UserMessageInput,
} from './types.ts'

/**
 * 一条 record 的持久化契约。
 *
 * 提交点只有一个：事件写入成功之后才进入日志。`durable` 的端口必须让这一行
 * 要么完整可见、要么完全不可见（失败时截回已提交长度）；`memory` 的事件不落盘。
 *
 * 构造时必须显式给出，没有缺省：「忘了注册端口」不能被当成「纯内存」而静默
 * 丢掉持久化。
 */
export type Durability =
  | { readonly kind: 'durable'; readonly commit: (event: RecordEvent) => Promise<void> }
  | { readonly kind: 'memory' }

/**
 * 提交端口连回滚都失败时抛出：文件里可能留着这条 record 不承认的字节。
 *
 * 收到它之后 record 进入 poisoned 终态，不再尝试追加——继续写只会造出重复 seq
 * 或粘行。这是唯一的停止条件，且只在「字节状态未知」时触发；普通的写入失败
 * （端口已截回已提交长度）不会走到这里。
 */
export class RecordPoisonedError extends Error {
  /**
   * @param recordId - 进入 poisoned 终态的 record。
   * @param options - 原始失败原因。
   */
  constructor(readonly recordId: RecordId, options?: { cause?: unknown }) {
    super(
      `record "${recordId}" is poisoned: a failed commit could not be rolled back, so the log file `
        + 'may hold bytes this record never accepted; refusing further appends',
      options,
    )
    this.name = 'RecordPoisonedError'
  }
}

/** 同步 `append()` 禁止写入的图片形状：还没归一成引用。 */
interface InlineImageCarrier {
  readonly type: 'image'
  readonly data?: unknown
}

/**
 * 拒绝一个不是当前格式的附件引用。
 *
 * 日志只存引用（id / mediaType / size / sha256 与展示字段），不存字节或路径；
 * 旧的内联 base64 形状在这里直接报错，不做转换。
 * @param ref - 块上的 `attachment`。
 * @param kind - 块类型，只用于错误信息。
 * @param where - 事件类型，只用于错误信息。
 */
function assertAttachmentRef(ref: unknown, kind: string, where: string): void {
  if (ref === null || typeof ref !== 'object' || Array.isArray(ref)) {
    throw new Error(`${where} ${kind} block needs an attachment reference object`)
  }
  const value = ref as { [key: string]: unknown }
  if (value.data !== undefined) {
    throw new Error(`${where} ${kind} block carries inline data; the log only stores attachment references`)
  }
  const strings = ['id', 'mediaType', 'sha256']
  for (const key of strings) {
    if (typeof value[key] !== 'string' || (value[key] as string).trim() === '') {
      throw new Error(`${where} ${kind} attachment.${key} must be a non-empty string`)
    }
  }
  if (!/^[0-9a-f]{64}$/.test(value.sha256 as string)) {
    throw new Error(`${where} ${kind} attachment.sha256 must be a 64-character hex digest`)
  }
  if (typeof value.size !== 'number' || !Number.isInteger(value.size) || value.size < 0) {
    throw new Error(`${where} ${kind} attachment.size must be a non-negative integer`)
  }
  for (const key of ['width', 'height']) {
    if (value[key] !== undefined && (typeof value[key] !== 'number' || !Number.isInteger(value[key]) || (value[key] as number) <= 0)) {
      throw new Error(`${where} ${kind} attachment.${key} must be a positive integer when present`)
    }
  }
  if (kind === 'file' && (typeof value.name !== 'string' || value.name === '')) {
    throw new Error(`${where} file attachment.name must be a non-empty string`)
  }
  if (value.name !== undefined && typeof value.name !== 'string') {
    throw new Error(`${where} ${kind} attachment.name must be a string when present`)
  }
}

/**
 * 校验消息事件的内容块；文本、引用块，以及 assistant 消息上的推理块。
 * @param blocks - 事件负载里的 `blocks`。
 * @param where - 事件类型，既用于错误信息，也决定推理块是否合法。
 */
function assertMessageBlocks(blocks: unknown, where: string): void {
  if (blocks === undefined) return
  if (!Array.isArray(blocks)) throw new Error(`${where} blocks must be an array`)
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') {
      throw new Error(`${where} blocks must contain objects`)
    }
    const value = block as { [key: string]: unknown }
    if (value.type === 'text') {
      if (typeof value.text !== 'string') throw new Error(`${where} text block needs a string text`)
      continue
    }
    if (value.type === 'reasoning') {
      // 推理块只属于 assistant 历史；工具结果与用户消息都不是推理内容。
      if (where !== 'assistant/message') {
        throw new Error(`${where} reasoning blocks are only valid on assistant/message`)
      }
      if (typeof value.text !== 'string' || value.text.trim() === '') {
        throw new Error(`${where} reasoning block needs a non-empty text`)
      }
      if (
        value.signature !== undefined
        && (typeof value.signature !== 'string' || value.signature.trim() === '')
      ) {
        throw new Error(`${where} reasoning block signature must be a non-empty string when present`)
      }
      continue
    }
    if (value.type !== 'image' && value.type !== 'file') {
      throw new Error(`${where} block type must be "text", "reasoning", "image" or "file"`)
    }
    if (value.data !== undefined) {
      throw new Error(`${where} ${value.type} block carries inline data; the log only stores attachment references`)
    }
    assertAttachmentRef(value.attachment, value.type, where)
  }
}

/**
 * 校验 assistant 消息的 toolCalls 数组；替换消息与 `assistant/message` 共用。
 * @param toolCalls - 事件负载里的 `toolCalls`。
 * @param where - 事件类型或替换来源，只用于错误信息。
 */
function assertToolCalls(toolCalls: unknown, where: string): void {
  if (toolCalls === undefined) return
  if (!Array.isArray(toolCalls)) throw new Error(`${where} toolCalls must be an array`)
  for (const call of toolCalls) {
    if (call === null || typeof call !== 'object') {
      throw new Error(`${where} toolCalls entries must be objects`)
    }
    const entry = call as { [key: string]: unknown }
    if (typeof entry.callId !== 'string' || entry.callId === '') {
      throw new Error(`${where} toolCalls entry needs a non-empty callId`)
    }
    if (typeof entry.name !== 'string' || entry.name === '') {
      throw new Error(`${where} toolCalls entry needs a non-empty name`)
    }
    if (typeof entry.arguments !== 'string') {
      throw new Error(`${where} toolCalls entry needs a string arguments`)
    }
  }
}

/**
 * 校验一条消息事件的负载形状（当前格式的唯一形状）。
 *
 * 持久化恢复与写入共用这一份：缺字段、字段类型不对、或旧的内联块都直接报错，
 * 不补默认值、不猜内容。
 * @param type - 事件类型。
 * @param data - 事件负载。
 */
export function assertMessageEventData(type: string, data: unknown): void {
  if (type !== 'user/message' && type !== 'assistant/message' && type !== 'tool/result') return
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${type} event data must be an object`)
  }
  const value = data as { [key: string]: unknown }
  if (typeof value.content !== 'string') throw new Error(`${type} event needs a string content`)
  assertMessageBlocks(value.blocks, type)
  if (type === 'user/message') {
    if (value.source !== undefined && typeof value.source !== 'string') {
      throw new Error('user/message event source must be a string when present')
    }
    return
  }
  if (type === 'tool/result') {
    if (typeof value.callId !== 'string' || value.callId === '') {
      throw new Error('tool/result event needs a non-empty callId')
    }
    if (value.isError !== undefined && typeof value.isError !== 'boolean') {
      throw new Error('tool/result event isError must be a boolean when present')
    }
    return
  }
  if (value.toolCalls === undefined) return
  assertToolCalls(value.toolCalls, 'assistant/message')
}

/**
 * 校验一份从磁盘恢复的事件日志里所有消息事件的负载。
 * @param events - 已按 seq 排好序的事件。
 */
export function assertRestoredEventData(events: readonly RecordEvent[]): void {
  for (const event of events) assertMessageEventData(event.type, event.data)
}

/**
 * 判断一段用户消息块里是否还有未归一的内联图片。
 * @param blocks - 调用方交给同步 `append()` 的内容块。
 * @returns 存在 `{ type: 'image', data }` 块时为 true。
 */
function hasInlineImage(blocks: unknown): boolean {
  if (!Array.isArray(blocks)) return false
  return blocks.some((block: InlineImageCarrier) => block?.type === 'image' && block.data !== undefined)
}

/**
 * 校验并复制一份文件引用，只保留 seam 声明的字段。
 *
 * 文件没有“内联字节 → 引用”的归一：写入方必须先用
 * `ctx.attachments.putFile()` 存储，再把完整引用交进来。半截引用会让历史回放
 * 与下载都失败，所以这里直接拒绝而不是原样写进日志。
 * @param ref - 调用方给出的文件引用。
 * @returns 冻结的、字段齐全的文件引用。
 */
function normalizeFileRef(ref: FileAttachmentRef): FileAttachmentRef {
  if (
    typeof ref?.id !== 'string' || ref.id === ''
    || typeof ref.mediaType !== 'string' || !/^[^\s/]+\/[^\s/]+$/.test(ref.mediaType)
    || typeof ref.size !== 'number' || !Number.isInteger(ref.size) || ref.size < 0
    || typeof ref.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(ref.sha256)
    || typeof ref.name !== 'string' || ref.name === ''
    || typeof ref.path !== 'string' || ref.path === ''
  ) {
    throw new Error(
      'user message file block needs a complete file attachment reference from ctx.attachments.putFile(); '
        + 'the log stores id, mediaType, size, sha256, name and the readable path',
    )
  }
  return Object.freeze({
    id: ref.id,
    mediaType: ref.mediaType,
    size: ref.size,
    sha256: ref.sha256,
    name: ref.name,
    path: ref.path,
  })
}

declare module 'cordis' {
  interface Events {
    /**
     * 一个 event 被追加到某个 record。
     * @direction emit
     * @param record - event 所属的 record。
     * @param event - 已提交的 event。
     */
    'record/append'(record: Record, event: RecordEvent): void
    /**
     * 一个 `record/append` 监听者抛错。事件已经提交，这只是通知失败。
     * @direction emit
     * @param record - event 所属的 record。
     * @param event - 已提交的 event。
     * @param error - 监听者抛出的错误。
     */
    'record/append-listener-failed'(record: Record, event: RecordEvent, error: unknown): void
  }
}

/** 拒绝一个无法无损往返 JSON 的值。 */
function reject(path: string, reason: string): never {
  throw new Error(`record event data is not lossless JSON at ${path}: ${reason}`)
}

/**
 * 深拷贝一个 JSON 值，拒绝一切会被 JSON 悄悄改变的东西。
 * @param value - 候选负载值。
 * @param path - 错误消息中使用的点分路径。
 * @param seen - 当前路径上的对象，用于环检测。
 * @returns 该值的不可变副本。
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

/** 为一个 event 类型派生内置消息。 */
function builtinMessage(event: RecordEvent): Message | undefined {
  switch (event.type) {
    case 'user/message': {
      const data = event.data as { content: string; blocks?: readonly MessageBlock[] }
      return {
        role: 'user',
        content: data.content,
        ...(data.blocks === undefined ? {} : { blocks: data.blocks }),
      }
    }
    case 'assistant/message': {
      const data = event.data as {
        content: string
        toolCalls?: readonly AssistantToolCall[]
        blocks?: readonly MessageBlock[]
      }
      return {
        role: 'assistant',
        content: data.content,
        ...(data.toolCalls === undefined ? {} : { toolCalls: data.toolCalls }),
        ...(data.blocks === undefined ? {} : { blocks: data.blocks }),
      }
    }
    case 'tool/result': {
      const data = event.data as {
        callId: CallId
        content: string
        isError?: boolean
        blocks?: readonly MessageBlock[]
      }
      return {
        role: 'tool',
        callId: data.callId,
        content: data.content,
        ...(data.isError === true ? { isError: true } : {}),
        ...(data.blocks === undefined ? {} : { blocks: data.blocks }),
      }
    }
    default:
      return undefined
  }
}

/** 一条替换事件解析出的跨度与替换消息。 */
interface Replacement {
  /** 替换事件自身的 seq；吸收判定按它排序，错误信息也点名它。 */
  readonly eventSeq: RecordSeq
  /** 被改写的第一个事件 seq。 */
  readonly startSeq: RecordSeq
  /** 被改写的最后一个事件 seq。 */
  readonly endSeq: RecordSeq
  /** 跨度内全部可见历史被替换成的那条消息。 */
  readonly message: Message
}

/**
 * 判断一个事件类型是否允许携带 `replace`。
 * @param type - 事件类型字符串。
 * @returns 在 {@link REPLACEMENT_EVENT_TYPES} 里时为 true。
 */
function isReplacementType(type: string): boolean {
  return (REPLACEMENT_EVENT_TYPES as readonly string[]).includes(type)
}

/**
 * 校验替换消息的形状：必须是 `Message` 三种角色之一，且不夹带别的角色的字段。
 * @param message - 事件负载里的 `replace.message`。
 * @param where - 事件类型，只用于错误信息。
 */
function assertReplacementMessage(message: unknown, where: string): asserts message is Message {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    throw new Error(`${where} replace.message must be a message object`)
  }
  const value = message as { [key: string]: unknown }
  if (typeof value.content !== 'string') {
    throw new Error(`${where} replace.message needs a string content`)
  }
  if (value.role === 'user') {
    if (value.toolCalls !== undefined) {
      throw new Error(`${where} replace.message cannot be a user message with toolCalls`)
    }
    if (value.callId !== undefined || value.isError !== undefined) {
      throw new Error(`${where} replace.message user role does not accept callId or isError`)
    }
    assertMessageBlocks(value.blocks, 'user/message')
    return
  }
  if (value.role === 'assistant') {
    if (value.callId !== undefined || value.isError !== undefined) {
      throw new Error(`${where} replace.message assistant role does not accept callId or isError`)
    }
    assertToolCalls(value.toolCalls, `${where} replace.message`)
    assertMessageBlocks(value.blocks, 'assistant/message')
    return
  }
  if (value.role === 'tool') {
    if (typeof value.callId !== 'string' || value.callId === '') {
      throw new Error(`${where} replace.message tool role needs a non-empty callId`)
    }
    if (value.isError !== undefined && typeof value.isError !== 'boolean') {
      throw new Error(`${where} replace.message isError must be a boolean when present`)
    }
    if (value.toolCalls !== undefined) {
      throw new Error(`${where} replace.message cannot be a tool message with toolCalls`)
    }
    assertMessageBlocks(value.blocks, 'tool/result')
    return
  }
  throw new Error(`${where} replace.message role must be "user", "assistant" or "tool"`)
}

/**
 * 把一个事件解析成替换跨度；不携带 `replace` 的事件返回 undefined。
 *
 * 校验在这里一次做完：白名单、范围、消息形状。`append()` 与折叠共用它，所以
 * 「恰好有 replace 字段的事件」无论从哪条路径进来都不能改写历史。
 * @param type - 事件类型。
 * @param data - 事件负载。
 * @param eventSeq - 替换事件自身的位置（append 时是即将提交的 seq）。
 * @returns 解析出的替换；该事件不替换历史时为 undefined。
 */
function replacementOf(type: string, data: unknown, eventSeq: RecordSeq): Replacement | undefined {
  const value = data !== null && typeof data === 'object' && !Array.isArray(data)
    ? data as { [key: string]: unknown }
    : undefined
  if (!isReplacementType(type)) {
    if (value !== undefined && Object.hasOwn(value, 'replace')) {
      throw new Error(
        `record event type "${type}" must not carry replace; only ${REPLACEMENT_EVENT_TYPES.join(', ')} may rewrite history`,
      )
    }
    return undefined
  }
  const where = `record ${type}`
  const replace = value?.replace
  if (replace === null || typeof replace !== 'object' || Array.isArray(replace)) {
    throw new Error(`${where} event needs a replace object with startSeq, endSeq and message`)
  }
  const raw = replace as { [key: string]: unknown }
  const startSeq = raw.startSeq
  const endSeq = raw.endSeq
  if (typeof startSeq !== 'number' || !Number.isInteger(startSeq) || startSeq < 0) {
    throw new Error(`${where} replace.startSeq must be a non-negative integer`)
  }
  if (typeof endSeq !== 'number' || !Number.isInteger(endSeq) || endSeq < 0) {
    throw new Error(`${where} replace.endSeq must be a non-negative integer`)
  }
  if (startSeq > endSeq) {
    throw new Error(`${where} replace.startSeq ${startSeq} must not be greater than replace.endSeq ${endSeq}`)
  }
  if (endSeq >= eventSeq) {
    throw new Error(`${where} replace.endSeq ${endSeq} must be less than the replacement event seq ${eventSeq}`)
  }
  const message = raw.message
  assertReplacementMessage(message, where)
  return { eventSeq, startSeq, endSeq, message }
}

/**
 * 判断两条跨度是否相交（含端点）。
 * @param left - 一条跨度。
 * @param right - 另一条跨度。
 * @returns 有公共 seq 时为 true。
 */
function spansOverlap(left: Replacement, right: Replacement): boolean {
  return left.startSeq <= right.endSeq && right.startSeq <= left.endSeq
}

/**
 * 判断 `outer` 是否包含 `inner` 的跨度（含相等）。
 * @param outer - 候选外层跨度。
 * @param inner - 候选内层跨度。
 * @returns 完全覆盖时为 true。
 */
function spanContains(outer: Replacement, inner: Replacement): boolean {
  return outer.startSeq <= inner.startSeq && inner.endSeq <= outer.endSeq
}

/**
 * 求出真正生效的替换：只认一个方向的吸收——后一条替换的跨度包含前一条的跨度时，
 * 前一条不输出。反向（早的宽、晚的窄）不构成吸收，两条都生效，由调用方按相交报错。
 * @param replacements - 已校验的替换，按日志顺序。
 * @returns 生效替换；跨度两两不重叠。
 */
function effectiveReplacements(replacements: readonly Replacement[]): readonly Replacement[] {
  const effective: Replacement[] = []
  for (let index = 0; index < replacements.length; index += 1) {
    const candidate = replacements[index]!
    const absorbed = replacements.some((later, laterIndex) =>
      laterIndex > index && spanContains(later, candidate))
    if (!absorbed) effective.push(candidate)
  }
  return effective
}

/**
 * 校验生效替换跨度互不重合并返回它们；部分相交是格式损坏，直接报错点名两个 seq。
 * @param replacements - 已校验的替换，按日志顺序。
 * @returns 生效替换。
 */
function assertReplacementSpans(replacements: readonly Replacement[]): readonly Replacement[] {
  const effective = effectiveReplacements(replacements)
  for (let index = 0; index < effective.length; index += 1) {
    const left = effective[index]!
    for (let other = index + 1; other < effective.length; other += 1) {
      const right = effective[other]!
      if (!spansOverlap(left, right)) continue
      throw new Error(
        `replacement events at seq ${left.eventSeq} and seq ${right.eventSeq} have intersecting spans `
          + `[${left.startSeq}..${left.endSeq}] and [${right.startSeq}..${right.endSeq}]`,
      )
    }
  }
  return effective
}

/**
 * 从事件日志折叠出模型可见历史，并保留每条消息的位置。
 *
 * 纯函数：只看传入的事件，不读 store、不缓存。契约：
 * 1. 输入必须是 `seq` 从 0 开始、密排的前缀，否则抛错；
 * 2. 替换消息输出在跨度起点（`replace.startSeq`），不是替换事件自身的位置；
 * 3. 跨度内的事件不投影；后一条替换的跨度包含前一条时，前一条不输出（吸收），
 *    反向包含不构成吸收；
 * 4. 生效替换的跨度必须互不重叠；相交是格式损坏，抛错并点名两个替换事件的 seq；
 * 5. `replace.endSeq` 必须小于替换事件自身的 seq；
 * 6. 只有内置的三种消息事件投影进历史；折叠不做调用/结果的配对校验，配对是
 *    写入端的不变量。
 * @param events - 按 seq 顺序的一段 record 事件，必须是密排前缀。
 * @returns 冻结的消息条目数组，按位置升序；替换消息带跨度起点。
 */
export function deriveMessageEntries(
  events: readonly RecordEvent[],
): readonly { readonly message: Message; readonly seq: RecordSeq }[] {
  const replacements: Replacement[] = []
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!
    if (event.seq !== index) {
      throw new Error(
        `deriveMessageEntries needs events that form a dense prefix starting at seq 0; `
          + `events[${index}] has seq ${event.seq}`,
      )
    }
    const replacement = replacementOf(event.type, event.data, event.seq)
    if (replacement !== undefined) replacements.push(replacement)
  }
  const effective = assertReplacementSpans(replacements)
  const starts = new Map<RecordSeq, Replacement>()
  for (const replacement of effective) starts.set(replacement.startSeq, replacement)
  const entries: Array<{ readonly message: Message; readonly seq: RecordSeq }> = []
  let index = 0
  while (index < events.length) {
    const replacement = starts.get(index)
    if (replacement !== undefined) {
      entries.push(Object.freeze({ seq: replacement.startSeq, message: Object.freeze(replacement.message) }))
      // 跨度内的事件全部被这一条替换吸收。
      index = replacement.endSeq + 1
      continue
    }
    const message = builtinMessage(events[index]!)
    if (message !== undefined) entries.push(Object.freeze({ seq: index, message: Object.freeze(message) }))
    index += 1
  }
  return Object.freeze(entries)
}

/**
 * 从事件日志折叠出模型可见历史的消息数组。
 * @param events - 按 seq 顺序的一段 record 事件，必须是密排前缀。
 * @returns 冻结的消息数组，顺序与 {@link deriveMessageEntries} 一致。
 */
export function deriveMessagesFromEvents(events: readonly RecordEvent[]): readonly Message[] {
  return Object.freeze(deriveMessageEntries(events).map((entry) => entry.message))
}

/** 一条只追加的、已验证 event 的日志，归属单个 {@link RecordStore}。 */
export class Record {
  /** 该 record 的稳定标识。 */
  readonly id: RecordId
  /** 供 fork 使用的来源信息。 */
  readonly meta: RecordMeta

  private store: RecordStore
  private durability: Durability
  private readonly log: RecordEvent[] = []
  private detached = false
  private poisoned = false
  /** 串行化提交：保证 seq 分配、写入与入日志三步不交错。 */
  private tail: Promise<unknown> = Promise.resolve()

  /**
   * 用一段种子前缀构建 record。
   * @param store - 拥有该 record 的 store。
   * @param id - 稳定标识。
   * @param durability - 持久化契约；必填，没有缺省。
   * @param seed - 待接管的、已校验的 event，按 seq 顺序。
   * @param meta - record 来自 fork 时的来源信息。
   */
  constructor(
    store: RecordStore,
    id: RecordId,
    durability: Durability,
    seed: readonly RecordEvent[] = [],
    meta: RecordMeta = {},
  ) {
    this.store = store
    this.id = id
    this.durability = durability
    this.meta = Object.freeze({ ...meta })
    for (const event of seed) this.log.push(event)
  }

  /** 该 record 是否已因回滚失败而停止接受追加。 */
  get isPoisoned(): boolean {
    return this.poisoned
  }

  /** 该 record 的事件是否落盘；`false` 表示它是显式声明的纯内存 record。 */
  get isDurable(): boolean {
    return this.durability.kind === 'durable'
  }

  /** 已提交 event 的数量，同时也是下一个 seq。 */
  get seq(): number {
    return this.log.length
  }

  /**
   * 全部已提交 event 的快照，按 seq 顺序。
   * @returns 冻结数组；后续追加不会影响它。
   */
  events(): readonly RecordEvent[] {
    return Object.freeze([...this.log])
  }

  /**
   * 读取一个已提交 event。
   * @param seq - event 的位置。
   * @returns 该 event；没有 event 处于该 seq 时为 undefined。
   */
  eventAt(seq: RecordSeq): RecordEvent | undefined {
    return this.log[seq]
  }

  /**
   * 校验负载后提交一个 event。
   *
   * 提交点只有一个：这一行写入成功之后，event 才进入日志、才对 `events()` /
   * `eventAt()` / `seq` 可见。写入失败时日志、seq 与文件都没有变——这条事件
   * 从未存在过，下一条 append 复用同一个 seq。调用方因此必须 `await`。
   *
   * 提交在 record 内部串行执行：并发调用按到达顺序排队，seq 分配与写入不会交错。
   * @param type - 声明的 event 类型。
   * @param data - 负载，必须可无损往返 JSON。
   * @returns 已提交的 event。
   */
  append<T extends RecordEventType>(type: T, data: RecordEventMap[T]): Promise<RecordEvent<T>> {
    const run = this.tail.then(() => this.commitEvent(type, data))
    // 队列只负责顺序：失败照常拒绝调用方，不留在队列上阻断后续提交。
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * 等当前已入队的提交全部完成。
   *
   * 旁路写入（任务生命周期、agent 间消息）允许不 await 自己的提交，但读方要按
   * `record.seq` 切「本轮新增了什么」时必须先等队列排空，否则在飞的提交会让切点
   * 偏小，把上一轮的事件当成本轮的。
   * @returns 队列排空时 resolve；某次提交失败不改变这里的结果（失败属于那次提交）。
   */
  async settled(): Promise<void> {
    await this.tail
  }

  /**
   * 把这条 record 的归属与提交端口交给另一个 store。
   *
   * 一个文件同一时刻只有一个写者（编号权唯一），所以写权交接时 record 本身不必
   * 重建：它带着已提交的日志与 seq 过去，新持有者从当前长度接着编号。交接排在
   * 串行队列里——换之前入队的提交仍走旧端口，换之后走新端口，中间不会有一条提交
   * 落在旧端口上却被新持有者当成自己的。
   * @param store - 新的注册表。
   * @param durability - 新的持久化契约。
   * @returns 交接完成（此前入队的提交全部走完）时 resolve。
   */
  rebind(store: RecordStore, durability: Durability): Promise<void> {
    const run = this.tail.then(() => {
      this.store = store
      this.durability = durability
    })
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * 一次提交的全部步骤；必须在串行队列里跑，中间不得有别的提交插入。
   * @param type - 声明的 event 类型。
   * @param data - 负载。
   * @returns 已提交的 event。
   */
  private async commitEvent<T extends RecordEventType>(
    type: T,
    data: RecordEventMap[T],
  ): Promise<RecordEvent<T>> {
    if (this.detached) {
      throw new Error(`record "${this.id}" has been removed from its store`)
    }
    if (this.poisoned) throw new RecordPoisonedError(this.id)
    if (
      (type === 'user/message' || type === 'tool/result' || type === 'assistant/message')
      && hasInlineImage((data as { blocks?: unknown }).blocks)
    ) {
      throw new Error(
        `record ${type} blocks with inline image data must be written through an attachment provider first `
          + '(user messages: record.appendUserMessage(); tool results: ctx.attachments.put()); '
          + 'the log only stores attachment references',
      )
    }
    // JSON 无损校验先做：它决定负载能不能进日志；消息事件的形状校验只接受
    // 当前格式，放在深拷贝之后，错误信息才指向真正的原因。
    const payload = snapshot(data, 'data', new Set()) as RecordEventMap[T]
    assertMessageEventData(type, payload)
    // 替换事件只能出现在白名单里；跨度与消息形状在这里一次校验，非法跨度不写进
    // 日志。生效区间是否相交属于折叠契约，写入端不预判。跨度对着队列内的长度
    // 校验：await 期间不会有别的提交插进来。
    replacementOf(type, payload, this.log.length)
    const event = Object.freeze({
      seq: this.log.length,
      time: Date.now(),
      type,
      data: payload,
    }) as RecordEvent<T>
    if (this.durability.kind === 'durable') {
      try {
        await this.durability.commit(event)
      } catch (error) {
        if (error instanceof RecordPoisonedError) this.poisoned = true
        throw error
      }
    }
    this.log.push(event)
    await this.store.publishAppend(this, event)
    return event
  }

  /**
   * 写入一条用户消息；图片与文件块都必须已经是存储引用。
   *
   * 本层不读也不写 `ctx.attachments`：字节在调用前由附件 provider 存好。已经
   * 带引用的块原样保留，因此从日志派生的消息可以再次写回。
   * @param input - 扁平文本与可选内容块。
   * @returns 已提交的 `user/message` event。
   */
  async appendUserMessage(
    input: UserMessageInput,
  ): Promise<RecordEvent<'user/message'>> {
    const blocks = this.normalizeBlocks(input.blocks)
    return await this.append('user/message', {
      content: input.content,
      ...(blocks === undefined ? {} : { blocks }),
      ...(input.source === undefined ? {} : { source: input.source }),
    })
  }

  /**
   * 校验用户消息块：文本原样保留，图片与文件都必须已经是存储引用。
   *
   * 本层不再接受内联图片字节，也不落盘：调用方要先用 `ctx.attachments.put()`
   * 存成引用再写日志。没有给块时返回 undefined，派生消息因此保持只带 `content`。
   * @param blocks - 调用方给的内容块。
   * @returns 只含文本、图片引用与文件引用的块；没有给块时为 undefined。
   */
  private normalizeBlocks(
    blocks: readonly UserMessageBlockInput[] | undefined,
  ): readonly MessageBlock[] | undefined {
    if (blocks === undefined) return undefined
    const normalized: MessageBlock[] = []
    for (const block of blocks) {
      if (block.type === 'text') {
        normalized.push({ type: 'text', text: block.text })
        continue
      }
      if (block.type === 'file') {
        normalized.push({ type: 'file', attachment: normalizeFileRef(block.attachment) })
        continue
      }
      const attachment = (block as unknown as { attachment?: unknown }).attachment
      if (attachment === undefined) {
        throw new Error(
          'user message image blocks must carry an attachment reference; inline base64 is no longer accepted — '
            + 'store the image first (ctx.attachments.put()) and pass the reference',
        )
      }
      normalized.push({ type: 'image', attachment: attachment as ImageAttachmentRef })
    }
    return normalized
  }

  /**
   * 从日志折叠出模型可见历史。
   * @returns 按 seq 顺序的不可变消息。
   */
  deriveMessages(): readonly Message[] {
    return deriveMessagesFromEvents(this.log)
  }

  /**
   * 在（含端点的）边界处 fork 这个 record。
   *
   * 新 record 的持久化契约必须显式给出：父 record 的提交端口绑的是父 record 的
   * 存储位置，不能被新 record 继承。
   * @param durability - 新 record 的持久化契约。
   * @param boundary - 最后一个继承的 seq；默认为最新 event。
   * @returns 复制了前缀的独立 record。
   */
  fork(durability: Durability, boundary: RecordSeq = this.log.length - 1): Record {
    if (this.log.length === 0) {
      if (boundary !== -1 && boundary !== 0) {
        throw new Error(`fork boundary ${boundary} is outside the committed log`)
      }
      return this.store.spawn([], { forkedFrom: this.id, inheritedEventCount: 0 }, durability)
    }
    if (!Number.isInteger(boundary) || boundary < 0 || boundary >= this.log.length) {
      throw new Error(`fork boundary ${boundary} is outside the committed log`)
    }
    const prefix = this.log.slice(0, boundary + 1)
    return this.store.spawn(prefix, { forkedFrom: this.id, inheritedEventCount: prefix.length }, durability)
  }

  /**
   * 标记该 record 已从 store 移除；之后 {@link append} 抛错。
   *
   * 已提交日志仍可读取，便于移除后做审计或离线转存。
   */
  detach(): void {
    this.detached = true
  }
}

/**
 * 给恢复出来的 record 补上悬空工具调用的明确结果。
 *
 * 记录里出现 `assistant/message.toolCalls`、却没有对应 `tool/result` 的调用，
 * 说明进程在工具执行期间中断。`tool/call` 事件给出能确定的事实：
 *
 * - 有 `tool/call`：调用开始时已经落盘，可能执行过，外部副作用无法证明；
 *   追加一条 `TOOL_OUTCOME_UNKNOWN:` 开头的 `isError` 结果，不当作成功，
 *   也不自动重试。
 * - 没有 `tool/call`：调用从未开始，没有副作用，可以安全重试；追加一条
 *   `TOOL_NOT_STARTED:` 开头的 `isError` 结果。
 *
 * 已有结果的调用不动；重复调用是幂等的（修复后的结果会被下一次扫描看到）。
 *
 * 先算出全部待补项再逐条提交：中途失败时抛出并点名 callId，已补的那几条是已
 * 提交事实，不回滚；没补的仍然是悬空调用，下一次扫描会再看到。
 * @param record - 要修复的 record。
 * @returns 本次追加的修复记录；没有悬空调用时为空数组。
 */
export async function repairDanglingToolCalls(
  record: Record,
): Promise<readonly RepairedToolCall[]> {
  const events = record.events()
  const withResults = new Set<string>()
  for (const event of events) {
    if (event.type !== 'tool/result') continue
    const callId = (event.data as { callId?: unknown }).callId
    if (typeof callId === 'string') withResults.add(callId)
  }
  const started = new Set<string>()
  for (const event of events) {
    if (event.type !== 'tool/call') continue
    const callId = (event.data as { callId?: unknown }).callId
    if (typeof callId === 'string') started.add(callId)
  }
  const dangling = new Map<string, string>()
  for (const event of events) {
    if (event.type !== 'assistant/message') continue
    const toolCalls = (event.data as { toolCalls?: readonly { callId?: unknown; name?: unknown }[] }).toolCalls ?? []
    for (const call of toolCalls) {
      if (typeof call.callId !== 'string' || typeof call.name !== 'string') continue
      if (!withResults.has(call.callId)) dangling.set(call.callId, call.name)
    }
  }
  const repaired: RepairedToolCall[] = []
  for (const [callId, toolName] of dangling) {
    if (withResults.has(callId)) continue
    withResults.add(callId)
    const status = started.has(callId) ? 'outcome-unknown' : 'not-started'
    try {
      await record.append('tool/result', {
        callId: callId as CallId,
        isError: true,
        content: status === 'outcome-unknown'
          ? `TOOL_OUTCOME_UNKNOWN: the tool call "${toolName}" started but no result was persisted `
            + '(the process may have crashed or been interrupted). Do not treat it as success, '
            + 'and verify the side effects before retrying.'
          : `TOOL_NOT_STARTED: the tool call "${toolName}" was requested but never started, `
            + 'so it had no side effects. Retrying it is safe.',
      })
    } catch (error) {
      throw new Error(
        `repairing dangling tool call "${callId}" (${toolName}) failed: `
          + (error instanceof Error ? error.message : String(error)),
        { cause: error },
      )
    }
    repaired.push({ callId, toolName, status })
  }
  return repaired
}
