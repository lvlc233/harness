/**
 * agent 间消息：兄弟/广播通信服务（`ctx.agentMessages`）与三个工具。
 *
 * 权限只看 `ctx.agentRelations` 的运行时单父树：父↔子、同父兄弟可以互发，跨树拒绝
 * 并说明原因，未知 agent 直接报错。消息不自动触发模型：收件方在下一步开始时通过
 * loop 的 pre-step 注入看到它（handle 可注入时），或用 `agent_inbox` 按 offset 拉取；
 * 两条路径都不消耗、不互相去重，语义写在 README。
 *
 * 持久化有两条腿：每条消息按收件人写进 `<home>/agent-messages/<agent>.jsonl`
 * 的持久 inbox（offset 是文件序号，重开进程可读），同时镜像成发送方 session record
 * 的 `agent/message` 事件作审计。子 agent 通常没有自己的 session id，所以 record
 * 镜像落在最近的带 session 的祖先；事件没有 projection，不会进入任何模型历史。
 *
 * @module @new-harness/agent-messages
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { brandString } from '@new-harness/brand'
import type { Agent, AgentHandle, AgentId } from '@new-harness/agent'
import type { AgentRelationRegistry } from '@new-harness/agent-relation'
import type { Record as RecordLog, RecordEventMap, RecordEventType, RecordId } from '@new-harness/record'
import { Service } from 'cordis'
import type { Context } from 'cordis'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** 消息类别：点对点或同父广播的一份副本。 */
export type AgentMessageKind = 'direct' | 'broadcast'

/** 一条 agent 间消息（也是持久 inbox 里的一行）。 */
export interface AgentMessage {
  /** 消息 id，形如 `msg-<epochMs>-<6 hex>`。 */
  readonly id: string
  /** 发送方 agent id。 */
  readonly from: AgentId
  /** 收件方 agent id。 */
  readonly to: AgentId
  /** 点对点还是广播副本。 */
  readonly kind: AgentMessageKind
  /** 正文；发送时受长度上限约束。 */
  readonly text: string
  /** 创建时间（epoch 毫秒）。 */
  readonly createdAt: number
  /**
   * 发送时是否成功排进了收件方的 pre-step 注入队列。
   *
   * `false` 表示只进了持久 inbox（收件方没有可注入的 handle，或注入时 agent 已被
   * 销毁）；消息仍可用 `agent_inbox` 读到，不是静默丢弃。
   */
  readonly delivered: boolean
  /** 同一次广播共享的 id；点对点消息省略。 */
  readonly broadcastId?: string
}

/** `mountAgentMessages()` 与服务的选项。 */
export interface AgentMessageOptions {
  /** harness home；持久 inbox 写在 `<home>/agent-messages/`。 */
  readonly home: string
  /** 单条消息正文上限（字符数，按码点计）；默认 4000。超限直接报错，不截断。 */
  readonly maxTextChars?: number
  /** `agent_inbox` 单次默认返回条数；默认 20。 */
  readonly inboxLimit?: number
  /** `agent_inbox` 单次返回条数硬上限；默认 50。 */
  readonly maxInboxLimit?: number
}

/** 一次投递的结果。 */
export interface AgentSendResult {
  /** 实际写入收件方 inbox 的消息。 */
  readonly message: AgentMessage
  /**
   * 是否成功把审计事件写进发送方（或最近祖先）的 session record。
   *
   * `false` 表示没有可写的 record（agent 没有 session 绑定，或 record 已不在注册表）；
   * inbox 持久化不受影响。
   */
  readonly recorded: boolean
}

/** 一次广播的结果。 */
export interface AgentBroadcastResult {
  /** 本次广播共享的 id。 */
  readonly id: string
  /** 发送方。 */
  readonly from: AgentId
  /** 每个收件方一份的投递结果，按兄弟建立顺序。 */
  readonly recipients: readonly AgentSendResult[]
}

/** `agent_inbox` / `inbox()` 的读取选项。 */
export interface AgentInboxOptions {
  /** 起始消息序号（0-based，含）；默认 0。 */
  readonly offset?: number
  /** 本次最多返回几条；默认 `inboxLimit`，上限 `maxInboxLimit`。 */
  readonly limit?: number
}

/** 一次 inbox 读取的结果。 */
export interface AgentInboxPage {
  /** 读的是谁的 inbox。 */
  readonly agent: AgentId
  /** 本次读取的起始序号。 */
  readonly offset: number
  /** 下一次读取应传的 offset；等于 offset + 返回条数（不会超过 total）。 */
  readonly nextOffset: number
  /** inbox 里的消息总数。 */
  readonly total: number
  /** 本页消息，按写入顺序。 */
  readonly messages: readonly AgentMessage[]
}

declare module '@new-harness/record' {
  interface RecordEventMap {
    /**
     * 一条 agent 间消息的审计事件，由发送方的 session record 追加。
     *
     * 不注册 projection：它不进入模型历史，也不参与请求重建。收件方的持久 inbox
     * 是另一份存储（`<home>/agent-messages/`），事件只记录「谁给谁发了什么」。
     */
    'agent/message': {
      /** 消息 id。 */
      id: string
      /** 发送方 agent id。 */
      from: string
      /** 收件方 agent id。 */
      to: string
      /** 点对点或广播副本。 */
      kind: AgentMessageKind
      /** 正文。 */
      text: string
      /** 创建时间（epoch 毫秒）。 */
      createdAt: number
      /** 同一次广播共享的 id；点对点省略。 */
      broadcastId?: string
    }
  }
}

/** 默认正文上限：4000 字符。 */
const DEFAULT_MAX_TEXT_CHARS = 4_000

/** 默认单次 inbox 返回条数。 */
const DEFAULT_INBOX_LIMIT = 20

/** 单次 inbox 返回条数硬上限。 */
const DEFAULT_MAX_INBOX_LIMIT = 50

/** 把错误压成单行文本。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 把正文按码点数检查上限。
 * @param text - 正文。
 * @param limit - 上限。
 * @returns 码点数。
 */
function assertText(text: unknown, limit: number): string {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new Error('message text must be a non-empty string')
  }
  const length = [...text].length
  if (length > limit) {
    throw new Error(`message text is ${length} characters, over the ${limit}-character limit`)
  }
  return text
}

/**
 * 让 inbox 文件名可安全落盘：agent id 编码后加 `.jsonl`。
 * @param agent - agent id。
 * @returns 文件名；不含路径分隔符。
 */
function inboxFileName(agent: AgentId): string {
  return `${encodeURIComponent(String(agent))}.jsonl`
}

/**
 * 生成消息 id。
 * @param now - 当前时间（epoch 毫秒）。
 * @returns `msg-<epochMs>-<6 hex>`。
 */
function newMessageId(now: number): string {
  return `msg-${now}-${randomBytes(3).toString('hex')}`
}

/**
 * 生成广播 id。
 * @param now - 当前时间（epoch 毫秒）。
 * @returns `bcast-<epochMs>-<6 hex>`。
 */
function newBroadcastId(now: number): string {
  return `bcast-${now}-${randomBytes(3).toString('hex')}`
}

/**
 * 把一条 inbox 记录校验成 {@link AgentMessage}。
 * @param value - JSON 解析结果。
 * @param file - 文件路径，只用于错误信息。
 * @param line - 行号（1-based），只用于错误信息。
 * @returns 校验过的消息。
 */
function readStoredMessage(value: unknown, file: string, line: number): AgentMessage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${file}:${line} must be a JSON object`)
  }
  const record = value as Record<string, unknown>
  if (
    typeof record.id !== 'string'
    || typeof record.from !== 'string'
    || typeof record.to !== 'string'
    || (record.kind !== 'direct' && record.kind !== 'broadcast')
    || typeof record.text !== 'string'
    || typeof record.createdAt !== 'number'
    || typeof record.delivered !== 'boolean'
  ) {
    throw new Error(`${file}:${line} is not a valid agent message`)
  }
  return Object.freeze({
    id: record.id,
    from: brandString<AgentId>(record.from),
    to: brandString<AgentId>(record.to),
    kind: record.kind,
    text: record.text,
    createdAt: record.createdAt,
    delivered: record.delivered,
    ...(typeof record.broadcastId === 'string' ? { broadcastId: record.broadcastId } : {}),
  })
}

/**
 * 渲染注入文本：让模型知道这是 agent 间消息，而不是用户指令。
 * @param message - 消息。
 * @returns 注入正文。
 */
function injectedContent(message: AgentMessage): string {
  return `[agent message] from=${String(message.from)} to=${String(message.to)} kind=${message.kind} id=${message.id}\n${message.text}`
}

/**
 * agent 消息服务：`ctx.agentMessages`。
 *
 * 只做投递、权限判定、持久 inbox 与 record 审计；不唤醒任何 driver。发送方由
 * 调用方（工具执行上下文）给出，服务不信任模型输入里的 from。
 */
export class AgentMessageService extends Service {
  static inject = ['agents', 'agentRelations']

  private readonly home: string
  private readonly maxTextChars: number
  private readonly inboxLimit: number
  private readonly maxInboxLimit: number
  /** 每个收件人一条 append 队列，保证同一文件的写入不交错。 */
  private readonly appends = new Map<string, Promise<void>>()

  /**
   * @param ctx - 拥有该服务的 context。
   * @param options - home 与长度/inbox 上限。
   */
  constructor(ctx: Context, options: AgentMessageOptions) {
    super(ctx, 'agentMessages')
    if (typeof options.home !== 'string' || options.home === '') {
      throw new Error('agent messages require a non-empty home directory')
    }
    this.home = options.home
    this.maxTextChars = options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS
    this.inboxLimit = options.inboxLimit ?? DEFAULT_INBOX_LIMIT
    this.maxInboxLimit = options.maxInboxLimit ?? DEFAULT_MAX_INBOX_LIMIT
    if (!Number.isInteger(this.maxTextChars) || this.maxTextChars <= 0) {
      throw new Error('agent messages maxTextChars must be a positive integer')
    }
    if (!Number.isInteger(this.inboxLimit) || this.inboxLimit <= 0) {
      throw new Error('agent messages inboxLimit must be a positive integer')
    }
    if (!Number.isInteger(this.maxInboxLimit) || this.maxInboxLimit < this.inboxLimit) {
      throw new Error('agent messages maxInboxLimit must be an integer >= inboxLimit')
    }
  }

  /** 持久 inbox 根目录（`<home>/agent-messages`）。 */
  get storeDir(): string {
    return join(this.home, 'agent-messages')
  }

  /**
   * 给一个 agent 发消息。
   *
   * 先查权限与未知 agent，再写收件人的持久 inbox，然后尝试 pre-step 注入；最后把
   * 审计事件写进发送方的 session record（没有就记 `recorded: false`）。
   * @param from - 发送方；由调用上下文解析，不接受模型伪造。
   * @param to - 收件方。
   * @param text - 正文。
   * @returns 投递结果。
   */
  async send(from: AgentId, to: AgentId, text: string): Promise<AgentSendResult> {
    const body = assertText(text, this.maxTextChars)
    const sender = this.liveAgent(from)
    const recipient = this.liveAgent(to)
    this.assertRelationship(sender, recipient)
    const createdAt = Date.now()
    const base = {
      id: newMessageId(createdAt),
      from: sender.id,
      to: recipient.id,
      kind: 'direct' as const,
      text: body,
      createdAt,
    }
    const message: AgentMessage = Object.freeze({
      ...base,
      delivered: this.inject(recipient, base),
    })
    await this.append(recipient.id, message)
    return Object.freeze({ message, recorded: await this.record(sender.id, message) })
  }

  /**
   * 给同父兄弟广播：每个兄弟各得一条独立消息（共享 `broadcastId`）。
   *
   * 只发给存活的直接兄弟，不含自己、不含父/子。没有父（根 agent）或没有存活兄弟时
   * 明确报错，不做空成功。
   * @param from - 发送方。
   * @param text - 正文。
   * @returns 每个收件方的投递结果。
   */
  async broadcast(from: AgentId, text: string): Promise<AgentBroadcastResult> {
    const body = assertText(text, this.maxTextChars)
    const sender = this.liveAgent(from)
    const relations = this.relations()
    const parent = relations.parentOf(sender.id)
    if (parent === undefined) {
      throw new Error(`agent "${String(sender.id)}" has no parent, so it has no siblings to broadcast to`)
    }
    const recipients = relations.childrenOf(parent)
      .filter((childId) => String(childId) !== String(sender.id))
      .flatMap((childId) => {
        const agent = this.ctx.agents.get(childId)
        return agent === undefined ? [] : [agent]
      })
    if (recipients.length === 0) {
      throw new Error(`agent "${String(sender.id)}" has no live siblings to broadcast to`)
    }
    const broadcastId = newBroadcastId(Date.now())
    const results: AgentSendResult[] = []
    for (const recipient of recipients) {
      const createdAt = Date.now()
      const base = {
        id: newMessageId(createdAt),
        from: sender.id,
        to: recipient.id,
        kind: 'broadcast' as const,
        text: body,
        createdAt,
        broadcastId,
      }
      const message: AgentMessage = Object.freeze({
        ...base,
        delivered: this.inject(recipient, base),
      })
      await this.append(recipient.id, message)
      results.push(Object.freeze({ message, recorded: await this.record(sender.id, message) }))
    }
    return Object.freeze({
      id: broadcastId,
      from: sender.id,
      recipients: Object.freeze(results),
    })
  }

  /**
   * 按 offset 读一个 agent 的持久 inbox。
   *
   * 读取不消耗、不修改任何状态：同一个 offset 重复读得到同一页。offset 是消息写入
   * 顺序的绝对序号（0-based）；读到末尾时 `nextOffset === total`。
   * @param agent - 谁的 inbox。
   * @param options - offset 与单页条数。
   * @returns 一页消息与偏移信息。
   */
  async inbox(agent: AgentId, options: AgentInboxOptions = {}): Promise<AgentInboxPage> {
    const offset = options.offset ?? 0
    if (!Number.isInteger(offset) || offset < 0) {
      throw new Error('inbox offset must be a non-negative integer')
    }
    const limit = options.limit ?? this.inboxLimit
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error('inbox limit must be a positive integer')
    }
    const effectiveLimit = Math.min(limit, this.maxInboxLimit)
    const all = await this.readAll(agent)
    const start = Math.min(offset, all.length)
    const page = all.slice(start, start + effectiveLimit)
    return Object.freeze({
      agent,
      offset,
      nextOffset: start + page.length,
      total: all.length,
      messages: Object.freeze(page),
    })
  }

  /**
   * 取一个存活 agent；未知或已销毁时明确报错。
   * @param id - agent id。
   * @returns 该 agent。
   */
  private liveAgent(id: AgentId): Agent {
    const agent = this.ctx.agents.get(id)
    if (agent === undefined) throw new Error(`unknown agent "${String(id)}": it is not live in this harness`)
    return agent
  }

  /**
   * 取归属图；没有挂载时明确失败而不是把所有人当陌生人。
   * @returns 归属图。
   */
  private relations(): AgentRelationRegistry {
    const relations = this.ctx.get('agentRelations')
    if (relations === undefined) {
      throw new Error('agent messaging requires the agent-relation service (mount @new-harness/agent-relation)')
    }
    return relations
  }

  /**
   * 权限判定：父↔子、同父兄弟放行，其余拒绝并说明原因。
   * @param from - 发送方（已确认存活）。
   * @param to - 收件方（已确认存活）。
   */
  private assertRelationship(from: Agent, to: Agent): void {
    if (String(from.id) === String(to.id)) {
      throw new Error(`agent "${String(from.id)}" cannot message itself`)
    }
    const relations = this.relations()
    const fromParent = relations.parentOf(from.id)
    const toParent = relations.parentOf(to.id)
    if (fromParent !== undefined && String(fromParent) === String(to.id)) return
    if (toParent !== undefined && String(toParent) === String(from.id)) return
    if (
      fromParent !== undefined
      && toParent !== undefined
      && String(fromParent) === String(toParent)
    ) {
      return
    }
    throw new Error(
      `agent "${String(from.id)}" cannot message "${String(to.id)}": they are in different trees`
      + ' (allowed: parent/child or a shared parent)',
    )
  }

  /**
   * 把消息排进收件方的 pre-step 注入队列。
   *
   * 不唤醒 agent、不改变 phase：只有下一次 step 开始时才被 `takeInjected()` 取走。
   * 收件方没有可注入的 handle（非本进程 runtime 或已销毁）时返回 false，消息仍在 inbox。
   * @param to - 收件方。
   * @param message - 消息的公共字段（不含 `delivered`）。
   * @returns 是否排进队列。
   */
  private inject(
    to: Agent,
    message: {
      readonly id: string
      readonly from: AgentId
      readonly to: AgentId
      readonly kind: AgentMessageKind
      readonly text: string
      readonly createdAt: number
      readonly broadcastId?: string
    },
  ): boolean {
    const handle = this.handleOf(to.id)
    if (handle === undefined) return false
    try {
      handle.inject({
        content: injectedContent({
          ...message,
          delivered: false,
        }),
        source: 'agent-message',
      })
      return true
    } catch {
      // agent 在注入瞬间被销毁：消息仍在 inbox，delivered 如实为 false。
      return false
    }
  }

  /**
   * 取一个 agent 的 handle。
   *
   * 注册表公开的观察面是 `Agent`；现行 runtime 在同一个对象上暴露 `handle`，所以这里
   * 按结构取它。拿不到时返回 undefined——注入路径不可用，调用方回落到 inbox-only，
   * 不伪造投递成功。
   * @param id - agent id。
   * @returns handle；不可用时 undefined。
   */
  private handleOf(id: AgentId): AgentHandle | undefined {
    const agent = this.ctx.agents.get(id)
    if (agent === undefined) return undefined
    return (agent as Agent & { readonly handle?: AgentHandle }).handle
  }

  /**
   * 把消息追加进收件人的持久 inbox；同一文件按队列串行写。
   * @param recipient - 收件方。
   * @param message - 消息。
   */
  private async append(recipient: AgentId, message: AgentMessage): Promise<void> {
    const key = inboxFileName(recipient)
    const previous = this.appends.get(key) ?? Promise.resolve()
    const next = previous.then(async () => {
      await mkdir(this.storeDir, { recursive: true })
      await appendFile(join(this.storeDir, key), `${JSON.stringify(message)}\n`, 'utf8')
    })
    this.appends.set(key, next.catch(() => {}))
    await next
  }

  /**
   * 读一个 agent 的全部 inbox 消息。
   *
   * 文件不存在视为空；任何一行不是合法消息都报错（带文件与行号）。崩溃留下的半个
   * append 会被如实暴露成损坏，而不是被跳过或和各下一条粘在一起——静默丢历史比
   * 报错更糟。
   * @param agent - 谁的 inbox。
   * @returns 消息数组。
   */
  private async readAll(agent: AgentId): Promise<AgentMessage[]> {
    const file = join(this.storeDir, inboxFileName(agent))
    let text: string
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw new Error(`cannot read agent inbox "${file}": ${messageOf(error)}`)
    }
    const lines = text.split('\n')
    const messages: AgentMessage[] = []
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]?.trim() ?? ''
      if (line === '') continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch (error) {
        throw new Error(`${file}:${index + 1} is not valid JSON: ${messageOf(error)}`)
      }
      messages.push(readStoredMessage(parsed, file, index + 1))
    }
    return messages
  }

  /**
   * 把审计事件写进发送方（或最近的带 session 的祖先）的 session record。
   * @param senderId - 发送方 agent id。
   * @param message - 已投递的消息。
   * @returns 是否写入成功。
   */
  private async record(senderId: AgentId, message: AgentMessage): Promise<boolean> {
    const record = this.recordFor(senderId)
    if (record === undefined) return false
    const data: RecordEventMap['agent/message'] = {
      id: message.id,
      from: String(message.from),
      to: String(message.to),
      kind: message.kind,
      text: message.text,
      createdAt: message.createdAt,
      ...(message.broadcastId === undefined ? {} : { broadcastId: message.broadcastId }),
    }
    try {
      await this.appendRecord(record, 'agent/message', data)
      return true
    } catch (error) {
      // 事件从未存在过（提交点前置）：这条审计没有落盘，如实报出来，不阻塞投递。
      process.stderr.write(`agent-messages: failed to record "${message.id}": ${messageOf(error)}\n`)
      return false
    }
  }

  /**
   * 找发送方该写进哪个 record：自身 sessionId，否则最近的带 sessionId 的祖先。
   * @param senderId - 发送方 agent id。
   * @returns record；没有可用会话时 undefined。
   */
  private recordFor(senderId: AgentId): RecordLog | undefined {
    const records = this.ctx.get('records')
    if (records === undefined) return undefined
    const relations = this.relations()
    const candidates: AgentId[] = [senderId, ...relations.ancestorsOf(senderId)]
    for (const candidate of candidates) {
      const agent = this.ctx.agents.get(candidate)
      const sessionId = agent?.sessionId
      if (sessionId === undefined) continue
      const record = records.get(brandString<RecordId>(sessionId))
      if (record !== undefined) return record
    }
    return undefined
  }

  /**
   * 类型安全的 record append：RecordEventMap 已在上面合并了 `agent/message`。
   * @param record - 目标 record。
   * @param type - 事件类型。
   * @param data - 负载。
   */
  private async appendRecord<T extends RecordEventType>(
    record: RecordLog,
    type: T,
    data: RecordEventMap[T],
  ): Promise<void> {
    await record.append(type, data)
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 {@link AgentMessageService} 提供的 agent 间消息服务。 */
    agentMessages: AgentMessageService
  }
}

/**
 * 把一条消息渲染成一行摘要。
 * @param message - 消息。
 * @returns 文本。
 */
function formatMessage(message: AgentMessage): string {
  return `message ${message.id}  from=${String(message.from)} to=${String(message.to)}`
    + `  kind=${message.kind}  delivered=${message.delivered}`
    + (message.broadcastId === undefined ? '' : `  broadcast=${message.broadcastId}`)
}

/**
 * 把广播结果渲染成多行。
 * @param result - 广播结果。
 * @returns 文本。
 */
function formatBroadcast(result: AgentBroadcastResult): string {
  const lines = [`broadcast ${result.id}  from=${String(result.from)}  recipients=${result.recipients.length}`]
  for (const entry of result.recipients) {
    lines.push(
      `-> ${String(entry.message.to)}  message=${entry.message.id}`
      + `  delivered=${entry.message.delivered}  recorded=${entry.recorded}`,
    )
  }
  return lines.join('\n')
}

/**
 * 把一页 inbox 渲染成多行：首行偏移计数，之后每条消息一段。
 * @param page - inbox 页。
 * @returns 文本；空页给 `(no messages)`。
 */
function formatInbox(page: AgentInboxPage): string {
  const lines = [
    `inbox ${String(page.agent)}  offset=${page.offset} next=${page.nextOffset} total=${page.total}`,
  ]
  if (page.messages.length === 0) {
    lines.push('(no messages)')
    return lines.join('\n')
  }
  page.messages.forEach((message, index) => {
    lines.push(
      `[${page.offset + index}] from=${String(message.from)} kind=${message.kind}`
      + ` at=${new Date(message.createdAt).toISOString()}`
      + (message.broadcastId === undefined ? '' : ` broadcast=${message.broadcastId}`),
    )
    for (const line of message.text.split(/\r?\n/)) lines.push(`    ${line}`)
  })
  return lines.join('\n')
}

/**
 * 从工具执行上下文取调用方 agent；缺失时明确报错，不接受模型伪造 from。
 * @param context - 工具执行上下文。
 * @returns 调用方 agent id。
 */
function callerOf(context: { readonly agent?: Agent }): AgentId {
  const agent = context.agent
  if (agent === undefined) throw new Error('this tool must be called by an agent (no calling agent in context)')
  return agent.id
}

/**
 * 挂载 agent 间消息服务与三个工具。
 *
 * 在 context 上注册 `ctx.agentMessages` 并声明 `agent_send`、`agent_broadcast`、
 * `agent_inbox`；同一 context 只能挂一次。发送方永远从工具执行上下文解析，输入的
 * `from` 不被接受。
 * @param ctx - 拥有 agents、agentRelations 与 tools 的 context。
 * @param options - home 与长度/inbox 上限。
 * @returns 移除工具的 disposer。
 */
export function mountAgentMessages(ctx: Context, options: AgentMessageOptions): () => void {
  const service = new AgentMessageService(ctx, options)
  const disposers: Array<() => void> = []
  const sendTool: ToolDefinition = {
    name: 'agent_send',
    description: 'Send a direct message to a sibling or parent/child agent (same tree). The message does not wake the recipient model; it is injected before its next step and also readable via agent_inbox.',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string' },
        text: { type: 'string' },
      },
      required: ['to', 'text'],
      additionalProperties: false,
    },
    execute: async (input, context): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const value = input as Record<string, unknown>
      if (typeof value.to !== 'string' || value.to === '') throw new Error('"to" must be a non-empty agent id')
      const result = await service.send(callerOf(context), brandString<AgentId>(value.to), value.text as string)
      return { content: `${formatMessage(result.message)}  recorded=${result.recorded}` }
    },
  }
  const broadcastTool: ToolDefinition = {
    name: 'agent_broadcast',
    description: 'Broadcast a message to every live sibling (same parent). Does not wake their models; each sibling gets its own copy in its inbox.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
    execute: async (input, context): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const value = input as Record<string, unknown>
      return { content: formatBroadcast(await service.broadcast(callerOf(context), value.text as string)) }
    },
  }
  const inboxTool: ToolDefinition = {
    name: 'agent_inbox',
    description: 'Read your own agent inbox by offset. Reading is idempotent: pass the returned next offset to read newer messages. Messages may also arrive as a pre-step injection.',
    parameters: {
      type: 'object',
      properties: {
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
      additionalProperties: false,
    },
    execute: async (input, context): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const value = input as Record<string, unknown>
      const offset = value.offset
      if (offset !== undefined && (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0)) {
        throw new Error('"offset" must be a non-negative integer')
      }
      const limit = value.limit
      if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0)) {
        throw new Error('"limit" must be a positive integer')
      }
      const page = await service.inbox(callerOf(context), {
        ...(offset === undefined ? {} : { offset }),
        ...(limit === undefined ? {} : { limit }),
      })
      return { content: formatInbox(page) }
    },
  }
  for (const tool of [sendTool, broadcastTool, inboxTool]) disposers.push(ctx.tools.declare(tool))
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
