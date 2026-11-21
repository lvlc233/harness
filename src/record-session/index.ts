/**
 * 会话：记录之上的一层会话语义。
 *
 * record 只存事件；这里定义"哪些事件算消息、怎么投影成模型历史、怎么 fork"。
 * 换一种会话形态（多轮、分叉、压缩隐藏）是改这里，不是改 record。
 */
import type { Message } from "../message/index.ts"
import { message as makeMessage } from "../message/index.ts"
import type { ContentPart } from "../message/index.ts"
import type { RecordEvent } from "../record/index.ts"
import { Record } from "../record/index.ts"
import type { RecordId, Seq } from "../ids/index.ts"
import { messageId, recordId, seq } from "../ids/index.ts"
import type { ToolCall, ToolDefinition } from "../tools/contract.ts"

export interface Usage {
  readonly input?: number
  readonly output?: number
}

/** 一条会话里能出现的事件。扩展要加事件类型时，在这里补一条。 */
export type SessionEventMap = {
  "system/message": { readonly text: string }
  "user/message": { readonly parts: readonly ContentPart[] }
  "assistant/message": { readonly parts: readonly ContentPart[] }
  "tool/call": { readonly call: ToolCall }
  "tool/result": { readonly call: ToolCall; readonly value?: unknown; readonly error?: string }
  "step/start": { readonly step: number }
  "step/end": {
    readonly step: number
    readonly reason: "final" | "tool-calls" | "error" | "interrupted"
  }
  usage: Usage
  error: { readonly message: string }
  interrupt: { readonly reason?: string }
  /** 请求头快照：这次调用带去的指令、工具清单与配置；只落账，不进历史。 */
  "request/header": {
    readonly system: string
    readonly tools: readonly ToolDefinition[]
    readonly maxOutputTokens?: number
    readonly reasoningEffort?: string
  }
  /** 把 [startSeq, endSeq) 这段从模型历史里藏起来；事件本身还在。summary 会替换成一条系统消息。 */
  compaction: { readonly startSeq: number; readonly endSeq: number; readonly summary?: string }
  /** fork 出来的会话，继承了多少条前缀事件。 */
  "session/inherited": { readonly fromSeq: number; readonly inheritedEvents: number }
}

/** 一条事件投影成哪些消息；返回空表示不进历史。 */
export type Projection = (event: RecordEvent) => Message | readonly Message[] | undefined

/** 会话事件的带类型视图：按 type 收窄 data。 */
export type SessionEvent = {
  [K in keyof SessionEventMap]: {
    readonly seq: Seq
    readonly time: number
    readonly type: K
    readonly data: SessionEventMap[K]
  }
}[keyof SessionEventMap]

interface Hidden {
  start: number
  end: number
}

export interface MessageEntry {
  readonly seq: number
  readonly message: Message
  readonly summary?: boolean
}

export interface SessionOptions {
  readonly id?: RecordId
  readonly record?: Record<SessionEventMap>
}

export class Session {
  readonly id: RecordId
  readonly record: Record<SessionEventMap>
  private readonly projections = new Map<string, Projection>()
  private cache: { seq: number; entries: readonly MessageEntry[] } | undefined

  constructor(options: SessionOptions = {}) {
    this.record = options.record ?? new Record<SessionEventMap>(options.id ?? recordId(crypto.randomUUID()))
    this.id = this.record.id
  }

  get seq(): number {
    return this.record.seq
  }

  /** 追加一条已知类型的事件；也可能是扩展自己注册过的类型。 */
  append<K extends keyof SessionEventMap & string>(type: K, data: SessionEventMap[K]): RecordEvent
  append(type: string, data: unknown): RecordEvent
  append(type: string, data: unknown): RecordEvent {
    validateSessionEvent(type, data)
    const event = this.record.append(type, data)
    this.cache = undefined
    return event
  }

  at(position: number): RecordEvent | undefined {
    return this.record.at(position)
  }

  read(from = 0, toExclusive = this.seq): readonly RecordEvent[] {
    return this.record.read(from, toExclusive)
  }

  /** 注册一种自定义事件的投影；返回撤销函数。 */
  registerProjection(type: string, projection: Projection): () => boolean {
    if (this.projections.has(type)) throw new Error(`投影已注册：${type}`)
    this.projections.set(type, projection)
    this.cache = undefined
    return () => {
      const removed = this.projections.delete(type)
      this.cache = undefined
      return removed
    }
  }

  /**
   * 崩溃或中断后收尾：给没有结果的工具调用补一条错误结果，让历史闭合。
   * 返回补了几条；重复调用不会再补。
   */
  repairInterrupted(reason = "工具调用被中断，没有结果"): number {
    const calls = new Map<string, ToolCall>()
    const resolved = new Set<string>()
    for (let position = 0; position < this.seq; position += 1) {
      const event = this.record.at(position) as SessionEvent | undefined
      if (!event) continue
      if (event.type === "tool/call") {
        calls.set(event.data.call.id, event.data.call)
      } else if (event.type === "assistant/message") {
        for (const part of event.data.parts) {
          if (part.type === "tool-call") calls.set(part.call.id, part.call)
        }
      } else if (event.type === "tool/result") {
        resolved.add(event.data.call.id)
      }
    }
    let repaired = 0
    for (const [id, call] of calls) {
      if (resolved.has(id)) continue
      this.append("tool/result", { call, error: reason })
      repaired += 1
    }
    return repaired
  }

  /** 当前模型历史：事件顺序、压缩隐藏之后的完整消息表。 */
  deriveMessages(): readonly Message[] {
    return this.entries().map(entry => entry.message)
  }

  /** 模型历史里每条消息对应的记录位置；压缩按位置切。 */
  entries(): readonly MessageEntry[] {
    if (this.cache?.seq === this.seq) return this.cache.entries
    const projected: MessageEntry[] = []
    const hidden: Hidden[] = []
    for (let position = 0; position < this.seq; position += 1) {
      const event = this.record.at(position) as SessionEvent | undefined
      if (!event) continue
      if (event.type === "compaction") {
        hidden.push({ start: event.data.startSeq, end: event.data.endSeq })
        if (event.data.summary) {
          // 摘要替换的是被藏起来的那段前缀，所以排在藏段起点，而不是压缩事件的位置。
          projected.push({
            seq: event.data.startSeq,
            summary: true,
            message: makeMessage(messageId(`${this.id}:summary:${position}`), "system", [
              { type: "text", text: event.data.summary },
            ]),
          })
        }
        continue
      }
      const custom = this.projections.get(event.type)
      const output = custom?.(event) ?? this.projectDefault(event)
      if (!output) continue
      for (const item of Array.isArray(output) ? output : [output]) {
        projected.push({ seq: position, message: item })
      }
    }
    projected.sort((left, right) => left.seq - right.seq)
    const entries = projected.filter(
      item => item.summary === true || !hidden.some(range => item.seq >= range.start && item.seq < range.end),
    )
    this.cache = { seq: this.seq, entries: Object.freeze(entries) }
    return this.cache.entries
  }

  /** 从某个序号（含）之前复制出一条新会话，并记下继承边界。 */
  fork(fromSeq: number = this.seq): Session {
    const child = new Session()
    child.record.load(this.record.copyPrefix(fromSeq))
    child.append("session/inherited", { fromSeq: seq(fromSeq), inheritedEvents: fromSeq })
    return child
  }

  async flush(): Promise<void> {
    await this.record.flush()
  }

  private projectDefault(event: SessionEvent): Message | undefined {
    const id = (position: Seq) => messageId(`${this.id}:${position}`)
    switch (event.type) {
      case "system/message":
        return makeMessage(id(event.seq), "system", [{ type: "text", text: event.data.text }])
      case "user/message":
        return makeMessage(id(event.seq), "user", event.data.parts)
      case "assistant/message":
        return makeMessage(id(event.seq), "assistant", event.data.parts)
      case "tool/result":
        return makeMessage(id(event.seq), "tool", [
          {
            type: "tool-result",
            call: event.data.call,
            ...(event.data.value === undefined ? {} : { value: event.data.value }),
            ...(event.data.error === undefined ? {} : { error: event.data.error }),
          },
        ])
      default:
        return undefined
    }
  }
}

/** surface 事件的形状检查：空消息、重复调用 id、缺字段在这里拒绝。 */
function validateSessionEvent(type: string, data: unknown): void {
  const record = data as { [key: string]: unknown }
  if (type === "user/message" || type === "assistant/message") {
    const parts = record["parts"]
    if (!Array.isArray(parts) || parts.length === 0) throw new Error(`${type} 至少要有一段内容`)
    if (type === "assistant/message") {
      const ids = new Set<string>()
      for (const part of parts) {
        if (!part || typeof part !== "object" || (part as { type?: unknown }).type !== "tool-call") continue
        const call = (part as { call?: { id?: unknown } }).call
        const id = call?.id
        if (typeof id !== "string" || id.length === 0) throw new Error("assistant/message 的 tool-call 缺少 id")
        if (ids.has(id)) throw new Error(`assistant/message 里 tool-call id 重复：${id}`)
        ids.add(id)
      }
    }
    return
  }
  if (type === "tool/result") {
    const call = record["call"] as { id?: unknown; name?: unknown } | undefined
    if (!call || typeof call.id !== "string" || call.id.length === 0) throw new Error("tool/result 缺少 call.id")
    if (typeof call.name !== "string" || call.name.length === 0) throw new Error("tool/result 缺少 call.name")
    return
  }
  if (type === "request/header") {
    if (typeof record["system"] !== "string") throw new Error("request/header 的 system 必须是字符串")
    if (!Array.isArray(record["tools"])) throw new Error("request/header 的 tools 必须是数组")
    return
  }
  if (type === "compaction") {
    const start = record["startSeq"]
    const end = record["endSeq"]
    if (typeof start !== "number" || typeof end !== "number" || start < 0 || end < start) {
      throw new Error("compaction 的区间不合法")
    }
  }
}
