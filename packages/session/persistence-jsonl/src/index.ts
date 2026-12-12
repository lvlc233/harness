/**
 * JSONL 会话持久化：把 record 的每个 event 追加到
 * `<home>/sessions/<recordId>.jsonl`，启动时按文件恢复 record。
 *
 * 文件第一行是 header（格式版本、record id、meta、会话元数据），之后一行一个
 * event。恢复用 `records.restore()`，保留原 seq、time 与 data；写完的每一行
 * 都是完整 JSON，崩溃留下的最后半行在读取时被忽略。
 *
 * @module @new-harness/session-persistence-jsonl
 */

import { appendFile, mkdir, readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { brandString } from '@new-harness/brand'
import { SessionPersistenceService, repairDanglingToolCalls } from '@new-harness/session-persistence'
import { withFileLock, writeFileAtomic } from '@new-harness/atomic-write'
import type { OpenedSession, OpenSessionOptions, SessionMeta } from '@new-harness/session-persistence'
import type { Context } from 'cordis'
import { sessionFile } from '@new-harness/home-paths'
import type {
  RecordEvent,
  RecordId,
  RecordMeta,
} from '@new-harness/record'

// 类型定义在 seam 包；这里再导出，保持既有 import 不必改动。
export type { OpenedSession, SessionMeta }

/**
 * 当前会话文件格式版本。
 *
 * 3 对应「历史由替换折叠派生」：`compaction/prune` / `compaction/checkpoint`
 * 事件带 `replace` 区间，fold 按区间输出替换消息。旧版本文件在 `open()` 处
 * 直接失败，不迁移、不猜。
 */
export const SESSION_FORMAT_VERSION = 3

/** 持久化选项。 */
export interface SessionPersistenceOptions {
  /** harness home；sessions 目录位于其下。 */
  readonly home: string
}

/** 文件第一行的 header。 */
interface SessionHeader {
  readonly format: 'new-harness.session'
  readonly version: typeof SESSION_FORMAT_VERSION
  readonly recordId: string
  readonly meta: RecordMeta
  /** 会话元数据；当前版本直接写在 header 里。 */
  readonly session?: SessionMeta
}

/**
 * 生成一个新的会话 id。
 * @returns 带时间与随机后缀的 id。
 */
function newSessionId(): string {
  const time = Date.now().toString(36)
  const random = Math.random().toString(36).slice(2, 8)
  return `session-${time}-${random}`
}

/**
 * 校验会话 id；非法 id 直接拒绝。
 * @param sessionId - 调用方给的会话 id。
 * @returns 原样返回合法 id。
 */
function assertSessionId(sessionId: string): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(sessionId) || sessionId.includes('..')) {
    throw new Error(`invalid session id "${sessionId}"`)
  }
  return sessionId
}

/**
 * 校验 header 的格式与版本；不匹配立即失败，不做迁移。
 * @param file - JSONL 文件，只用于错误信息。
 * @param header - 解析出来的 header。
 */
function assertHeader(file: string, header: SessionHeader): void {
  if (header.format !== 'new-harness.session') {
    throw new Error(`session file "${file}" has an unsupported header`)
  }
  if (header.version !== SESSION_FORMAT_VERSION) {
    throw new Error(
      `session file "${file}" has session format version ${String(header.version)}; ` +
      `this build reads version ${SESSION_FORMAT_VERSION} and does not migrate`,
    )
  }
}

/**
 * 读取并校验一个会话文件。
 * @param file - JSONL 文件。
 * @returns header 与事件。
 */
async function readSession(file: string): Promise<{ header: SessionHeader; events: RecordEvent[]; truncated: boolean }> {
  const text = await readFile(file, 'utf8')
  const lines = text.split('\n').filter((line) => line.trim().length > 0)
  const first = lines.shift()
  if (first === undefined) throw new Error(`session file "${file}" is empty`)
  const header = JSON.parse(first) as SessionHeader
  assertHeader(file, header)
  const events: RecordEvent[] = []
  let truncated = false
  for (const [index, line] of lines.entries()) {
    try {
      events.push(JSON.parse(line) as RecordEvent)
    } catch (error) {
      // 只忽略文件末尾的半行；中间损坏直接报错。调用方会把它从文件里截掉，
      // 否则下一次追加会把半行挤到中间，之后的 open 必失败。
      if (index === lines.length - 1) {
        truncated = true
        break
      }
      throw new Error(`session file "${file}" is corrupt at event ${index}: ${String(error)}`)
    }
  }
  for (const [index, event] of events.entries()) {
    if (event.seq !== index || typeof event.type !== 'string') {
      throw new Error(`session file "${file}" has an invalid event at seq ${index}`)
    }
  }
  return { header, events, truncated }
}

/**
 * 只读第一行 header。
 * @param file - JSONL 文件。
 * @returns header。
 */
async function readHeader(file: string): Promise<SessionHeader> {
  const text = await readFile(file, 'utf8')
  const first = text.split('\n', 1)[0]
  if (first === undefined || first.trim().length === 0) throw new Error(`session file "${file}" is empty`)
  const header = JSON.parse(first) as SessionHeader
  assertHeader(file, header)
  return header
}

/**
 * 序列化 header 与事件。
 * @param header - header。
 * @param events - 事件。
 * @returns 文件文本。
 */
function serializeSession(header: SessionHeader, events: readonly RecordEvent[]): string {
  return [JSON.stringify(header), ...events.map((event) => JSON.stringify(event))].join('\n') + '\n'
}

/**
 * 读取会话元数据；文件不存在时返回空对象。版本不符会直接报错。
 * @param home - harness home。
 * @param sessionId - 会话 id。
 * @returns 元数据。
 */
export async function readSessionMeta(home: string, sessionId: string): Promise<SessionMeta> {
  try {
    const header = await readHeader(sessionFile(home, assertSessionId(sessionId)))
    return header.session ?? {}
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
}

/**
 * 写入会话元数据：合并进当前版本的 header。文件不存在或版本不符时报错。
 * @param home - harness home。
 * @param sessionId - 会话 id。
 * @param meta - 要写入的元数据。
 */
export async function writeSessionMeta(home: string, sessionId: string, meta: SessionMeta): Promise<void> {
  const file = sessionFile(home, assertSessionId(sessionId))
  // 读-合并-写整条文件：锁住会话文件，避免两个进程各自读到旧 header 后互相覆盖；
  // 写用原子替换，崩溃/读方不会看到半截 JSONL。
  await withFileLock(file, { waitMs: 2_000 }, async () => {
    const text = await readFile(file, 'utf8')
    const lines = text.split('\n')
    const header = JSON.parse(lines[0] ?? '{}') as SessionHeader
    assertHeader(file, header)
    const next: SessionHeader = {
      ...header,
      session: { ...(header.session ?? {}), ...meta },
    }
    lines[0] = JSON.stringify(next)
    await writeFileAtomic(file, lines.join('\n'), { permissions: 0o644 })
  })
}

/**
 * 只读一个已保存会话的事件。
 * @param home - harness home。
 * @param sessionId - 会话 id。
 * @returns 事件数组。
 */
export async function readSessionEvents(home: string, sessionId: string): Promise<readonly RecordEvent[]> {
  const { events } = await readSession(sessionFile(home, assertSessionId(sessionId)))
  return Object.freeze(events)
}

/** `forkSession()` 的选项。 */
export interface ForkSessionOptions {
  /**
   * 复制到哪个 seq（**含**切点）；允许落在开放轮次中间。省略时复制到最后一个
   * `turn/end`（只保留已结束的轮次，尾部事件不复制）。
   */
  readonly atSeq?: number
}

/**
 * 从已有会话分叉出一个新会话。
 *
 * 前缀按 seq 原样复制；子会话 header 的继承标记 `forkedFrom` /
 * `inheritedEventCount` 在写文件时就落好，不追加合成事件。切点事件本身包含在
 * 前缀里；不存在的事件直接拒绝。
 * @param home - harness home。
 * @param sessionId - 源会话 id。
 * @param options - 可选的切点（`atSeq` 含切点）。
 * @returns 新会话 id。
 */
export async function forkSession(
  home: string,
  sessionId: string,
  options: ForkSessionOptions = {},
): Promise<string> {
  const source = await readSession(sessionFile(home, assertSessionId(sessionId)))
  let cutoff: number
  if (options.atSeq !== undefined) {
    if (!Number.isInteger(options.atSeq) || options.atSeq < 0 || options.atSeq >= source.events.length) {
      throw new RangeError(`atSeq must be between 0 and ${source.events.length - 1}`)
    }
    cutoff = options.atSeq + 1
  } else {
    cutoff = source.events.length
    for (let index = source.events.length - 1; index >= 0; index -= 1) {
      if (source.events[index]!.type === 'turn/end') {
        cutoff = index + 1
        break
      }
    }
  }
  const events = source.events.slice(0, cutoff)
  const id = newSessionId()
  // 会话状态就在刚读出的 header 里，不再二次读文件：源文件在两次读之间消失
  // 不能让 fork 丢掉 mode/plan/budget 后仍然成功。
  const meta: SessionMeta = source.header.session ?? {}
  const header: SessionHeader = {
    format: 'new-harness.session',
    version: SESSION_FORMAT_VERSION,
    recordId: id,
    meta: {
      forkedFrom: source.header.recordId as RecordId,
      inheritedEventCount: cutoff,
    },
    session: {
      createdAt: Date.now(),
      title: meta.title === undefined ? `Fork of ${sessionId}` : `${meta.title} (fork)`,
      ...(meta.provider === undefined ? {} : { provider: meta.provider }),
      ...(meta.model === undefined ? {} : { model: meta.model }),
      ...(meta.reasoningEffort === undefined ? {} : { reasoningEffort: meta.reasoningEffort }),
      ...(meta.mode === undefined ? {} : { mode: meta.mode }),
      // 预算随会话状态一起继承：fork 的前缀用量也算进新会话的累计。
      ...(meta.budget === undefined ? {} : { budget: meta.budget }),
    },
  }
  await mkdir(join(home, 'sessions'), { recursive: true })
  await writeFileAtomic(sessionFile(home, id), serializeSession(header, events), { permissions: 0o644 })
  return id
}

/** 会话列表里的一行。 */
export interface SessionSummary {
  /** 会话 id。 */
  readonly id: string
  /** 文件最后修改时间（epoch 毫秒）。 */
  readonly updatedAt: number
  /** 显式标题。 */
  readonly title?: string
  /**
   * 会话当前的模型选择：provider / 模型 / 可选的推理力度。
   *
   * 与 `readSessionMeta()` 读到的会话头一致；切换模型选择后这里跟着变，客户端
   * 列表因此不用打开会话正文就能显示当前模型。
   */
  readonly provider?: string
  /** 会话当前的模型。 */
  readonly model?: string
  /** 会话级推理力度；只在用户显式选择后出现。 */
  readonly reasoningEffort?: string
  /** 父会话 id；subagent 子会话使用。 */
  readonly parent?: string
  /** 计划是否激活；没有进入过计划或读不出会话头时省略。 */
  readonly plan?: boolean
  /** 第一条 user 消息的单行预览；没有或读不出时省略。 */
  readonly preview?: string
  /**
   * 读取或校验失败的原因。
   *
   * 文件仍在列表里（它是磁盘上的一个会话），但读不出 header 时不能拿默认值
   * 冒充正常会话：这一行的 `error` 说明为什么没有标题、模型与计划状态。
   */
  readonly error?: string
}

/**
 * 把一条消息压成单行预览。
 * @param text - 原始文本。
 * @param max - 最大字符数。
 * @returns 单行文本。
 */
function previewOf(text: string, max = 80): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/**
 * 列出某个 home 下的会话，按修改时间从新到旧。
 *
 * 只读文件，不创建 context、不恢复 record。读不出的会话（坏 JSONL、非当前
 * 格式版本）仍然列出来——它是磁盘上的一个文件——但带 `error`，且不填从会话头
 * 推导的标题、模型与计划字段；不把读失败当成一个正常的空会话。
 * @param home - harness home。
 * @returns 会话摘要数组。
 */
export async function listSessions(home: string): Promise<readonly SessionSummary[]> {
  const dir = join(home, 'sessions')
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze([])
    throw error
  }
  const summaries: SessionSummary[] = []
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue
    const id = name.slice(0, -'.jsonl'.length)
    const file = join(dir, name)
    const info = await stat(file)
    let meta: SessionMeta | undefined
    let preview: string | undefined
    let error: string | undefined
    try {
      const loaded = await readSession(file)
      meta = loaded.header.session ?? {}
      const first = loaded.events.find((event) => event.type === 'user/message')
      if (first !== undefined) {
        const content = (first.data as { content?: unknown }).content
        if (typeof content === 'string' && content.trim().length > 0) preview = previewOf(content)
      }
    } catch (readError) {
      error = readError instanceof Error ? readError.message : String(readError)
    }
    summaries.push({
      id,
      updatedAt: info.mtimeMs,
      ...(meta?.title === undefined ? {} : { title: meta.title }),
      ...(meta?.provider === undefined ? {} : { provider: meta.provider }),
      ...(meta?.model === undefined ? {} : { model: meta.model }),
      ...(meta?.reasoningEffort === undefined ? {} : { reasoningEffort: meta.reasoningEffort }),
      ...(meta?.parent === undefined ? {} : { parent: meta.parent }),
      ...(error === undefined ? {} : { error }),
      ...(preview === undefined ? {} : { preview }),
    })
  }
  return Object.freeze(summaries.sort((left, right) => right.updatedAt - left.updatedAt))
}

/** 一次没能落盘的追加。 */
export interface SessionWriteFailure {
  /** 事件属于哪个会话。 */
  readonly sessionId: string
  /** 被丢掉的事件的 seq；日志里因此会留下这个洞。 */
  readonly seq: number
  /** 失败原因。 */
  readonly error: Error
}

/**
 * `flush()` 报告的写入失败。
 *
 * 名字里带 `seq` 是刻意的：调用方需要知道**哪几条**事件没进文件，而不只是
 * 「写失败了」；重放时那个洞就是这么定位的。
 */
export class SessionWriteError extends Error {
  /** 本次报告涉及的追加，按发生顺序。 */
  readonly failures: readonly SessionWriteFailure[]

  /** 该实例累计没能落盘的追加数（含本次）。 */
  readonly lostEvents: number

  /**
   * @param failures - 本次报告涉及的追加。
   * @param lostEvents - 累计丢失条数。
   */
  constructor(failures: readonly SessionWriteFailure[], lostEvents: number) {
    const seqs = failures.map((failure) => `${failure.sessionId}:${failure.seq}`).join(', ')
    const first = failures[0]
    super(
      `session log append failed ${failures.length} time(s) since the last flush (${lostEvents} in total); not persisted: ${seqs}: ${first?.error.message ?? 'unknown error'}`,
      first === undefined ? undefined : { cause: first.error },
    )
    this.name = 'SessionWriteError'
    this.failures = Object.freeze([...failures])
    this.lostEvents = lostEvents
  }
}

/** 把一个 record 的日志持久化到 JSONL；实现 seam 的 `ctx.sessionPersistence`。 */
export class SessionPersistence extends SessionPersistenceService {
  /** 依赖 record 注册表。 */
  static inject = ['records']

  /** harness home。 */
  readonly home: string

  /** record id → 文件路径。 */
  private readonly files = new Map<string, string>()

  /** 每个文件一条写入链，保证追加不交错。 */
  private readonly chains = new Map<string, Promise<void>>()

  /**
   * 自上次 `flush()` 起没能落盘的追加。
   *
   * 事件已经交给 `record.append()`、调用方不可能收到同步错误，所以失败在这里
   * 留底，由下一个 `flush()`（loop 的检查点屏障）抛出；不静默吞掉、也不重试。
   */
  private failures: SessionWriteFailure[] = []

  /** 累计没有落盘的追加数；跨 `flush()` 不清零，作为已发生的事实留下。 */
  private lostEvents = 0

  private disposed = false

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param options - home 路径。
   */
  constructor(ctx: Context, options: SessionPersistenceOptions) {
    super(ctx)
    this.home = options.home
    const files = this.files
    const chains = this.chains
    const ensureDir = async (): Promise<void> => {
      await mkdir(join(this.home, 'sessions'), { recursive: true })
    }
    const writeLine = (sessionId: string, file: string, line: string, seq: number): Promise<void> => {
      const previous = chains.get(file) ?? Promise.resolve()
      const next = previous.then(async () => {
        await ensureDir()
        // header 改写拿的是同一把跨进程锁：不取锁的 append 会被 header 的
        // 「读-合并-整文件替换」盖掉，跨进程时丢事件。
        await withFileLock(file, { waitMs: 5_000 }, async () => {
          await appendFile(file, line + '\n', 'utf8')
        })
      })
      // 失败不留在写入链上：链继续推进后续写入，失败由 flush（也就是 loop 的
      // 检查点屏障）统一暴露；否则一次失败会让该文件后续 append 永不执行，
      // 并在没人 flush 时变成未处理的 rejection。
      const settled = next.catch((error: unknown) => {
        this.failures.push({ sessionId, seq, error: error instanceof Error ? error : new Error(String(error)) })
        this.lostEvents += 1
      })
      chains.set(file, settled)
      return settled
    }
    this.ctx.on('record/append', (record, event) => {
      if (this.disposed) return
      const file = files.get(String(record.id))
      if (file === undefined) return
      void writeLine(String(record.id), file, JSON.stringify(event), event.seq)
    })
    ctx.effect(() => async () => {
      this.disposed = true
      await this.flush()
    }, 'sessionPersistence.flush()')
  }

  /**
   * 打开一个会话；给定 id 且文件存在时恢复，否则新建。
   *
   * `options.mustExist` 是 resume 指定具体 id 时的守卫：文件不存在就报错，
   * 不新建一个同 id 的空会话。
   * @param sessionId - 可选的会话 id。
   * @param options - 打开选项。
   * @returns 打开的会话。
   */
  async open(sessionId?: string, options: OpenSessionOptions = {}): Promise<OpenedSession> {
    const id = sessionId === undefined ? newSessionId() : assertSessionId(sessionId)
    const existing = this.ctx.records.get(brandString<RecordId>(id))
    if (existing !== undefined) {
      return { record: existing, sessionId: id, created: false }
    }
    const file = sessionFile(this.home, id)
    let header: SessionHeader | undefined
    let events: RecordEvent[] = []
    let truncated = false
    let created = false
    try {
      const loaded = await readSession(file)
      events = loaded.events
      header = loaded.header
      truncated = loaded.truncated
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || (error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error
      }
    }
    if (header === undefined) {
      if (options.mustExist === true) {
        throw new Error(`session "${id}" does not exist; resume requires an existing session`)
      }
      created = true
      header = {
        format: 'new-harness.session',
        version: SESSION_FORMAT_VERSION,
        recordId: id,
        meta: {},
        session: { createdAt: Date.now() },
      }
      await mkdir(join(this.home, 'sessions'), { recursive: true })
      await writeFileAtomic(file, serializeSession(header, []), { permissions: 0o644 })
    }
    // 末尾半行已经被忽略；如果还留在文件里，下一次追加会把它挤到中间。
    // 在恢复前原子重写为「header + 已校验事件」，截断只做一次。
    if (truncated) {
      await writeFileAtomic(file, serializeSession(header, events), { permissions: 0o644 })
    }
    // header 里的 recordId 是文件自述的身份；复制/改名后的文件不能按新文件名
    // 静默恢复成另一条 record。
    if (header.recordId !== id) {
      throw new Error(`session file "${file}" declares record id "${header.recordId}", expected "${id}"`)
    }
    const record = this.ctx.records.restore(
      brandString<RecordId>(id),
      events,
      header.meta,
    )
    this.files.set(id, file)
    // 恢复时先补悬空工具调用的明确结果（未开始 / 结果未知），再 flush：修复本身
    // 必须落盘，否则下次恢复会重复修复；flush 失败则 open 失败，不把一个只修在
    // 内存里的会话交出去。
    const repaired = repairDanglingToolCalls(record)
    if (repaired.length > 0) await this.flush()
    return { record, sessionId: id, created }
  }

  /**
   * 给会话设置显示标题。
   * @param sessionId - 会话 id。
   * @param title - 标题文本。
   */
  async setTitle(sessionId: string, title: string): Promise<void> {
    await this.mutateMeta(sessionId, { title })
  }

  /**
   * 合并写入会话元数据。
   * @param sessionId - 会话 id。
   * @param patch - 要覆盖的字段。
   */
  async updateMeta(sessionId: string, patch: Partial<SessionMeta>): Promise<void> {
    await this.mutateMeta(sessionId, patch)
  }

  /**
   * 在写入链上合并元数据，避免与事件追加交错。
   * @param sessionId - 会话 id。
   * @param patch - 要覆盖的字段。
   */
  private async mutateMeta(sessionId: string, patch: Partial<SessionMeta>): Promise<void> {
    const file = sessionFile(this.home, sessionId)
    const previous = this.chains.get(file) ?? Promise.resolve()
    // 合并发生在 writeSessionMeta 的跨进程锁内，这里不再预读，避免陈旧快照覆盖。
    // 前一次写入失败不该拦住这一次：排队只保证先后，不承担失败传播；每次写入的
    // 成败都由各自的调用方从 `await next` 上看到。
    const next = previous.catch(() => {}).then(async () => {
      await writeSessionMeta(this.home, sessionId, patch)
    })
    // 链上留的这份只用于排下一次写入：它不是任何调用方的结果，所以它自己的拒绝
    // 必须先被消化，否则一次锁超时就会变成无人处理的拒绝，把整个宿主带走。
    this.chains.set(file, next.catch(() => {}))
    await next
  }

  /**
   * 找最近修改过的会话文件。
   * @returns 会话 id；没有任何会话时为 undefined。
   */
  async latest(): Promise<string | undefined> {
    const dir = join(this.home, 'sessions')
    let names: string[]
    try {
      names = await readdir(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    let best: { id: string; time: number } | undefined
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue
      const id = name.slice(0, -'.jsonl'.length)
      const info = await stat(join(dir, name))
      if (best === undefined || info.mtimeMs > best.time) best = { id, time: info.mtimeMs }
    }
    return best?.id
  }

  /**
   * 列出全部会话 id，按修改时间从新到旧。
   * @returns 会话 id 数组。
   */
  async list(): Promise<readonly string[]> {
    const dir = join(this.home, 'sessions')
    let names: string[]
    try {
      names = await readdir(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze([])
      throw error
    }
    const entries: Array<{ id: string; time: number }> = []
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue
      const id = name.slice(0, -'.jsonl'.length)
      const info = await stat(join(dir, name))
      entries.push({ id, time: info.mtimeMs })
    }
    return Object.freeze(entries.sort((left, right) => right.time - left.time).map((entry) => entry.id))
  }

  /**
   * 等待所有写入落盘。
   *
   * 任何一次 append 失败都会在这里抛出（第一次失败的原因）；事件已经交给
   * `record.append()`，调用方只能通过这个检查点屏障得知写入没有成功。
   *
   * 报过就清空：再抛一次旧失败不会带来新信息，却会把一个只是瞬时写不动的会话
   * 永久判死。失败清单随报随清，累计条数 `lostEvents` 保留，所以「丢过几次」
   * 仍然查得到。
   * @returns 全部写入链完成时 resolve。
   */
  async flush(): Promise<void> {
    await Promise.all([...this.chains.values()])
    if (this.failures.length === 0) return
    const failures = this.failures
    this.failures = []
    throw new SessionWriteError(failures, this.lostEvents)
  }
}

export default SessionPersistence
