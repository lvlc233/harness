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

import { mkdir, open, readdir, readFile, stat, truncate } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { brandString } from '@new-harness/brand'
import { SessionPersistenceService } from '@new-harness/session-persistence'
import { withFileLock, writeFileAtomic } from '@new-harness/atomic-write'
import type { OpenedSession, OpenSessionOptions, SessionMeta } from '@new-harness/session-persistence'
import type { Context } from 'cordis'
import { sessionFile } from '@new-harness/home-paths'
import { RecordPoisonedError } from '@new-harness/record'
import type {
  Durability,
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
async function readSession(file: string): Promise<{
  header: SessionHeader
  events: RecordEvent[]
  /** 末尾有一行没写完；它必须被截掉，否则下一次追加会把它挤到中间。 */
  truncated: boolean
  /** 文件不以换行结尾：最后一行完整但缺换行，下一次追加会与它粘成一行。 */
  missingNewline: boolean
}> {
  const text = await readFile(file, 'utf8')
  const missingNewline = text.length > 0 && !text.endsWith('\n')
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
  return { header, events, truncated, missingNewline }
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

/**
 * 一次没能提交的追加。
 *
 * 名字里带 `seq` 是刻意的：调用方需要知道**哪一条**事件没有进入文件，而不只是
 * 「写失败了」。这条事件从未存在过——文件已经截回已提交长度，内存日志也没有
 * 推进，所以下一条事件复用同一个 seq，文件不会因此出现洞。
 */
export class SessionCommitError extends Error {
  /** 事件属于哪个会话。 */
  readonly sessionId: string

  /** 没有提交的事件的 seq。 */
  readonly seq: number

  /**
   * @param sessionId - 会话 id。
   * @param seq - 没有提交的事件的 seq。
   * @param cause - 底层失败。
   */
  constructor(sessionId: string, seq: number, cause: unknown) {
    super(
      `session "${sessionId}" event ${seq} was not committed: `
        + (cause instanceof Error ? cause.message : String(cause)),
      { cause },
    )
    this.name = 'SessionCommitError'
    this.sessionId = sessionId
    this.seq = seq
  }
}

/** 一个已打开会话文件的写入状态。 */
interface FileState {
  /** 文件路径。 */
  readonly file: string
  /**
   * 已确认的字节长度。
   *
   * 前 `committedLength` 字节是完整行，且最后一个字节是换行。写入失败时截回这里，
   * 这一行就要么完整可见、要么完全不可见。
   */
  committedLength: number
  /** 串行链：提交写入与 header 改写共用，保证两者不交错。 */
  chain: Promise<unknown>
}

/** 把一个 record 的日志持久化到 JSONL；实现 seam 的 `ctx.sessionPersistence`。 */
export class SessionPersistence extends SessionPersistenceService {
  /** 依赖 record 注册表。 */
  static inject = ['records']

  /** harness home。 */
  readonly home: string

  /** record id → 文件写入状态。 */
  private readonly files = new Map<string, FileState>()

  /** 锁释放失败的累计次数。 */
  private lockReleaseFailures = 0

  private disposed = false

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param options - home 路径。
   */
  constructor(ctx: Context, options: SessionPersistenceOptions) {
    super(ctx)
    this.home = options.home
    ctx.effect(() => async () => {
      this.disposed = true
      await this.flush()
    }, 'sessionPersistence.flush()')
  }

  /**
   * 锁释放失败的累计次数。
   *
   * 写入已经成功时锁文件残留是独立事件：提交不受影响，但「锁删不掉」必须查得到，
   * 否则这个目录会悄悄变成谁都要等到超时的死锁。
   */
  get releaseFailures(): number {
    return this.lockReleaseFailures
  }

  /**
   * 构造某条 record 的提交端口。
   *
   * 端口是 `Record.append()` 的提交点：它返回成功，这条事件才算存在。写入失败时
   * 文件截回已提交长度，调用方拿到 `SessionCommitError`；截断也失败时拿到
   * `RecordPoisonedError`，record 自此拒绝追加。
   * @param sessionId - 会话 id。
   * @param state - 该文件的写入状态。
   * @returns 提交端口。
   */
  private commitOf(sessionId: string, state: FileState): (event: RecordEvent) => Promise<void> {
    return async (event) => {
      if (this.disposed) {
        throw new SessionCommitError(
          sessionId,
          event.seq,
          new Error('session persistence is already disposed'),
        )
      }
      const line = JSON.stringify(event) + '\n'
      const bytes = Buffer.byteLength(line, 'utf8')
      const run = state.chain.then(() => this.appendCommitted(sessionId, state, line, bytes, event.seq))
      // 链只负责先后：失败照常拒绝调用方，不留在链上阻断后续提交。
      state.chain = run.then(() => undefined, () => undefined)
      return run
    }
  }

  /**
   * 在锁内追加一行；失败时截回已提交长度。
   * @param sessionId - 会话 id。
   * @param state - 该文件的写入状态。
   * @param line - 已序列化的一行（含换行）。
   * @param bytes - 这一行的字节数。
   * @param seq - 事件 seq，只用于错误信息。
   */
  private async appendCommitted(
    sessionId: string,
    state: FileState,
    line: string,
    bytes: number,
    seq: number,
  ): Promise<void> {
    try {
      await withFileLock(state.file, {
        waitMs: 5_000,
        onReleaseError: () => {
          this.lockReleaseFailures += 1
        },
      }, async () => {
        let handle: FileHandle
        try {
          handle = await open(state.file, 'a')
        } catch (error) {
          // 打开就失败：一个字节都没写，文件没变，不需要回退。
          throw new SessionCommitError(sessionId, seq, error)
        }
        try {
          // 自己循环补短写：write 可能只写一部分而不报错，留下的半行会与下一行粘
          // 在一起。
          const buffer = Buffer.from(line, 'utf8')
          let offset = 0
          while (offset < buffer.length) {
            const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset)
            offset += bytesWritten
          }
          await handle.close()
          state.committedLength += bytes
        } catch (error) {
          // 截回已提交长度：这一行要么完整可见，要么完全不可见。截断也失败时文件
          // 状态未知，继续写只会造出重复 seq 或粘行。
          try {
            await truncate(state.file, state.committedLength)
          } catch (rollbackError) {
            throw new RecordPoisonedError(brandString<RecordId>(sessionId), { cause: rollbackError })
          }
          throw new SessionCommitError(sessionId, seq, error)
        }
      })
    } catch (error) {
      if (error instanceof SessionCommitError || error instanceof RecordPoisonedError) throw error
      // 取锁失败：这一行一个字节都没写。
      throw new SessionCommitError(sessionId, seq, error)
    }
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
      // 纯内存 record 不能被当成已打开的会话交出去：它的事件从来不会落盘，
      // 认领它等于把「没有持久化」伪装成「已经持久化」。
      if (!existing.isDurable) {
        throw new Error(
          `record "${id}" already exists as a memory-only record; refusing to adopt it as session "${id}"`,
        )
      }
      return { record: existing, sessionId: id, created: false }
    }
    const file = sessionFile(this.home, id)
    let header: SessionHeader | undefined
    let events: RecordEvent[] = []
    let needsRewrite = false
    let created = false
    try {
      const loaded = await readSession(file)
      events = loaded.events
      header = loaded.header
      needsRewrite = loaded.truncated || loaded.missingNewline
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
    // 末尾半行已经被忽略；缺换行的最后一行会在下一次追加时与新行粘在一起。
    // 在恢复前原子重写为「header + 已校验事件」，只做一次。
    if (needsRewrite) {
      await writeFileAtomic(file, serializeSession(header, events), { permissions: 0o644 })
    }
    // header 里的 recordId 是文件自述的身份；复制/改名后的文件不能按新文件名
    // 静默恢复成另一条 record。
    if (header.recordId !== id) {
      throw new Error(`session file "${file}" declares record id "${header.recordId}", expected "${id}"`)
    }
    // 已提交长度取重写之后的实际大小：截断重写会重新序列化，字节数可能变。
    const state: FileState = {
      file,
      committedLength: (await stat(file)).size,
      chain: Promise.resolve(),
    }
    this.files.set(id, state)
    const durability: Durability = { kind: 'durable', commit: this.commitOf(id, state) }
    const record = this.ctx.records.restore(
      brandString<RecordId>(id),
      events,
      durability,
      header.meta,
    )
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
   * 在提交链上合并元数据，避免与事件追加交错。
   *
   * header 改写是整文件替换：它必须排在已提交的写入之后，读到的行数才不少于已
   * 提交 seq；替换之后已提交长度也要跟着更新，否则下一次写入失败时截回的是旧
   * 长度。
   * @param sessionId - 会话 id。
   * @param patch - 要覆盖的字段。
   */
  private async mutateMeta(sessionId: string, patch: Partial<SessionMeta>): Promise<void> {
    const file = sessionFile(this.home, sessionId)
    const state = this.files.get(sessionId)
    const previous = state?.chain ?? Promise.resolve()
    // 合并发生在 writeSessionMeta 的跨进程锁内，这里不再预读，避免陈旧快照覆盖。
    // 前一次操作失败不该拦住这一次：排队只保证先后，不承担失败传播。
    const next = previous.catch(() => {}).then(async () => {
      await writeSessionMeta(this.home, sessionId, patch)
      if (state !== undefined) state.committedLength = (await stat(file)).size
    })
    // 链上留的这份只用于排下一次操作：它不是任何调用方的结果，所以它自己的拒绝
    // 必须先被消化，否则一次锁超时就会变成无人处理的拒绝，把整个宿主带走。
    if (state !== undefined) state.chain = next.catch(() => {})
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
   * 等待所有在途的提交与 header 改写完成。
   *
   * 提交点已经在 `append()` 上：写失败当场 reject，不存在「已提交但没落盘」的状态，
   * 所以这里没有失败可汇报。它只是给关闭与检查点一个「链已排空」的屏障。
   * @returns 全部链完成时 resolve。
   */
  async flush(): Promise<void> {
    await Promise.all([...this.files.values()].map((state) => state.chain))
  }
}

export default SessionPersistence
