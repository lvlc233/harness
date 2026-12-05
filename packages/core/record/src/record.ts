/**
 * 只追加的 record 日志：无损 JSON 的 event 校验、派生的模型历史，
 * 以及 fork。拥有实例的 service 在 `index.ts`；本模块只负责一条日志，
 * 不承担别的职责。
 *
 * @module @new-harness/record
 */

import type { HiddenRange } from './types.ts'
import type { RecordStore } from './index.ts'
import type { FileAttachmentRef, ImageAttachmentRef } from '@new-harness/attachment'
import type {
  AppendOptions,
  Message,
  MessageBlock,
  MessageProjection,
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
 * 校验消息事件的内容块；只接受文本块与引用块。
 * @param blocks - 事件负载里的 `blocks`。
 * @param where - 事件类型，只用于错误信息。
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
    if (value.type !== 'image' && value.type !== 'file') {
      throw new Error(`${where} block type must be "text", "image" or "file"`)
    }
    if (value.data !== undefined) {
      throw new Error(`${where} ${value.type} block carries inline data; the log only stores attachment references`)
    }
    assertAttachmentRef(value.attachment, value.type, where)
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
  if (!Array.isArray(value.toolCalls)) throw new Error('assistant/message toolCalls must be an array')
  for (const call of value.toolCalls) {
    if (call === null || typeof call !== 'object') {
      throw new Error('assistant/message toolCalls entries must be objects')
    }
    const entry = call as { [key: string]: unknown }
    if (typeof entry.callId !== 'string' || entry.callId === '') {
      throw new Error('assistant/message toolCalls entry needs a non-empty callId')
    }
    if (typeof entry.name !== 'string' || entry.name === '') {
      throw new Error('assistant/message toolCalls entry needs a non-empty name')
    }
    if (typeof entry.arguments !== 'string') {
      throw new Error('assistant/message toolCalls entry needs a string arguments')
    }
  }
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
  ) {
    throw new Error(
      'user message file block needs a complete file attachment reference from ctx.attachments.putFile(); '
        + 'the log only stores references with id, mediaType, size, sha256 and name',
    )
  }
  return Object.freeze({
    id: ref.id,
    mediaType: ref.mediaType,
    size: ref.size,
    sha256: ref.sha256,
    name: ref.name,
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

/** 一条只追加的、已验证 event 的日志，归属单个 {@link RecordStore}。 */
export class Record {
  /** 该 record 的稳定标识。 */
  readonly id: RecordId
  /** 供 fork 使用的来源信息。 */
  readonly meta: RecordMeta

  private readonly store: RecordStore
  private readonly log: RecordEvent[] = []
  private readonly hidden: HiddenRange[] = []
  private detached = false

  /**
   * 用一段种子前缀构建 record。
   * @param store - 拥有该 record 及其 projection 的 store。
   * @param id - 稳定标识。
   * @param seed - 待接管的、已校验的 event，按 seq 顺序。
   * @param meta - record 来自 fork 时的来源信息。
   * @param hidden - 随前缀一起继承的隐藏区间。
   */
  constructor(
    store: RecordStore,
    id: RecordId,
    seed: readonly RecordEvent[] = [],
    meta: RecordMeta = {},
    hidden: readonly HiddenRange[] = [],
  ) {
    this.store = store
    this.id = id
    this.meta = Object.freeze({ ...meta })
    for (const event of seed) this.log.push(event)
    for (const range of hidden) this.hidden.push({ ...range })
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
   * @param type - 声明的 event 类型。
   * @param data - 负载，必须可无损往返 JSON。
   * @param options - 可选的派生历史表面替换。
   * @returns 已提交的 event。
   */
  append<T extends RecordEventType>(type: T, data: RecordEventMap[T], options: AppendOptions = {}): RecordEvent<T> {
    if (this.detached) {
      throw new Error(`record "${this.id}" has been removed from its store`)
    }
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
      // `at` 记下产生隐藏的替换 event 的 seq，fork 只继承 boundary 以内的区间。
      this.hidden.push({ startSeq, endSeq, at: this.log.length })
    }
    // JSON 无损校验先做：它决定负载能不能进日志；消息事件的形状校验只接受
    // 当前格式，放在深拷贝之后，错误信息才指向真正的原因。
    const payload = snapshot(data, 'data', new Set()) as RecordEventMap[T]
    assertMessageEventData(type, payload)
    const event = Object.freeze({
      seq: this.log.length,
      time: Date.now(),
      type,
      data: payload,
    }) as RecordEvent<T>
    this.log.push(event)
    this.store.publishAppend(this, event)
    return event
  }

  /**
   * 写入一条用户消息；图片与文件块都必须已经是存储引用。
   *
   * 本层不读也不写 `ctx.attachments`：字节在调用前由附件 provider 存好。已经
   * 带引用的块原样保留，因此从日志派生的消息可以再次写回。
   * @param input - 扁平文本与可选内容块。
   * @param options - 可选的派生历史表面替换。
   * @returns 已提交的 `user/message` event。
   */
  async appendUserMessage(
    input: UserMessageInput,
    options: AppendOptions = {},
  ): Promise<RecordEvent<'user/message'>> {
    const blocks = this.normalizeBlocks(input.blocks)
    return this.append('user/message', {
      content: input.content,
      ...(blocks === undefined ? {} : { blocks }),
      ...(input.source === undefined ? {} : { source: input.source }),
    }, options)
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
   * 从日志与 store 的 projection 表派生出模型历史。
   * @returns 按 seq 顺序的不可变消息，被替换的区间已隐藏。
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
   * 在（含端点的）边界处 fork 这个 record。
   * @param boundary - 最后一个继承的 seq；默认为最新 event。
   * @returns 复制了前缀的独立 record。
   */
  fork(boundary: RecordSeq = this.log.length - 1): Record {
    if (this.log.length === 0) {
      if (boundary !== -1 && boundary !== 0) {
        throw new Error(`fork boundary ${boundary} is outside the committed log`)
      }
      return this.store.spawn([], { forkedFrom: this.id, inheritedEventCount: 0 }, [])
    }
    if (!Number.isInteger(boundary) || boundary < 0 || boundary >= this.log.length) {
      throw new Error(`fork boundary ${boundary} is outside the committed log`)
    }
    const prefix = this.log.slice(0, boundary + 1)
    // 只继承 boundary 以内已经生效的隐藏区间；替换 event 在边界之后的，子 record
    // 应当看到替换前的原始历史。
    const hidden = this.hidden.filter((range) => range.at <= boundary)
    return this.store.spawn(
      prefix,
      { forkedFrom: this.id, inheritedEventCount: prefix.length },
      hidden,
    )
  }

  /**
   * 标记该 record 已从 store 移除；之后 {@link append} 抛错。
   *
   * 已提交日志仍可读取，便于移除后做审计或离线转存。
   */
  detach(): void {
    this.detached = true
  }

  /** 某个 seq 是否落在被替换的区间内。 */
  private isHidden(seq: RecordSeq): boolean {
    return this.hidden.some((range) => seq >= range.startSeq && seq <= range.endSeq)
  }
}

/**
 * 给恢复出来的 record 补上悬空工具调用的未知结果。
 *
 * 记录里出现 `assistant/message.toolCalls`、却没有对应 `tool/result` 的调用，
 * 说明进程在工具执行期间中断：外部副作用是否发生无法证明。这里追加一条
 * `tool/result`（`isError: true`，内容以 `TOOL_OUTCOME_UNKNOWN:` 开头）平衡
 * transcript，让派生历史不把调用当成功，也不自动重试。已有结果的调用不动；
 * 重复调用是幂等的（修复后的结果会被下一次扫描看到）。
 * @param record - 要修复的 record。
 * @returns 本次追加的修复记录；没有悬空调用时为空数组。
 */
export function repairDanglingToolCalls(record: Record): readonly RepairedToolCall[] {
  const events = record.events()
  const withResults = new Set<string>()
  for (const event of events) {
    if (event.type !== 'tool/result') continue
    const callId = (event.data as { callId?: unknown }).callId
    if (typeof callId === 'string') withResults.add(callId)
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
    record.append('tool/result', {
      callId: callId as CallId,
      isError: true,
      content: `TOOL_OUTCOME_UNKNOWN: the tool call "${toolName}" was recorded but no result was persisted `
        + '(the process may have crashed or been interrupted). Do not treat it as success, do not retry automatically, '
        + 'and verify the side effects before retrying.',
    })
    repaired.push({ callId, toolName })
  }
  return repaired
}
