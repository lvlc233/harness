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

import { mkdir, open, readdir, readFile, stat, truncate, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { brandString } from '@new-harness/brand'
import { SessionPersistenceService } from '@new-harness/session-persistence'
import { writeFileAtomic } from '@new-harness/atomic-write'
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
 * 把一段会话元数据合并进 header，整文件原子替换。
 *
 * 不加锁：会话文件的写权由生命周期租约保证唯一（见 {@link SessionPersistence}），
 * 拿到租约的实例才被允许调它。读-改-写之间没有别的写者，原子替换只负责让读方
 * 看到旧内容或完整的新内容。
 * @param file - 会话文件。
 * @param meta - 要合并的元数据。
 */
async function rewriteHeader(file: string, meta: Partial<SessionMeta>): Promise<void> {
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
  /** 用户是否置顶该会话。 */
  readonly pinned?: boolean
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
  /** 是否有过用户/Agent 消息；空启动会话为 false，读取失败时省略。 */
  readonly hasMessages?: boolean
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
    let hasMessages: boolean | undefined
    let error: string | undefined
    try {
      const loaded = await readSession(file)
      meta = loaded.header.session ?? {}
      hasMessages = loaded.events.some((event) => event.type === 'user/message' || event.type === 'assistant/message')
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
      ...(meta?.pinned === undefined ? {} : { pinned: meta.pinned }),
      ...(meta?.provider === undefined ? {} : { provider: meta.provider }),
      ...(meta?.model === undefined ? {} : { model: meta.model }),
      ...(meta?.reasoningEffort === undefined ? {} : { reasoningEffort: meta.reasoningEffort }),
      ...(meta?.parent === undefined ? {} : { parent: meta.parent }),
      ...(error === undefined ? {} : { error }),
      ...(preview === undefined ? {} : { preview }),
      ...(hasMessages === undefined ? {} : { hasMessages }),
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

/**
 * 会话文件的写权已经被别人持有时抛出。
 *
 * 一个文件同一时刻只有一个写者：两个写者各自从文件内容起编号，撞出的重复 seq
 * 与「整文件替换抹掉已提交行」在事后都无法分辨谁对谁错。第二个写者必须当场失败。
 */
export class SessionWriteConflictError extends Error {
  /** 会话 id。 */
  readonly sessionId: string

  /** 冲突的 home。 */
  readonly home: string

  /** 持有写权的进程 pid；同进程冲突时为本进程自己的 pid。 */
  readonly holderPid: number

  /**
   * @param sessionId - 会话 id。
   * @param home - harness home。
   * @param holderPid - 持有写权的进程 pid。
   * @param detail - 补充说明。
   */
  constructor(sessionId: string, home: string, holderPid: number, detail: string) {
    super(`session "${sessionId}" in "${home}" already has a writer: ${detail}`)
    this.name = 'SessionWriteConflictError'
    this.sessionId = sessionId
    this.home = home
    this.holderPid = holderPid
  }
}

/** 归属表里的一条：稳定 token + 持有写权的实例。 */
interface WriterClaim {
  /**
   * 实例自己的身份标记。
   *
   * 不直接比较实例：cordis 的 service 每次取到的是一个新的 Proxy，按引用比较会
   * 把「同一个实例」判成「另一个实例」。token 是实例上的普通属性，穿过 Proxy 拿到
   * 的始终是同一个对象。
   */
  readonly token: object
  /** 持有写权的实例。 */
  readonly instance: SessionPersistence
}

/**
 * 进程内的写权归属表：home + 会话 id → 持有写权的持久化实例。
 *
 * 跨 context 共享，因为写权是文件的事实而不是某个 context 的事实。两个 context
 * 各自打开同一个会话（重载 profile、切换模式）今天会造出两个 record 各自编号；
 * 这张表让第二次打开当场失败，交接则走 {@link SessionPersistence.handOver}。
 */
const writers = new Map<string, WriterClaim>()

/**
 * 归属表的键。
 * @param home - harness home。
 * @param sessionId - 会话 id。
 * @returns 键。
 */
function writerKey(home: string, sessionId: string): string {
  return `${home}\u0000${sessionId}`
}

/**
 * 会话文件的生命周期租约路径。
 * @param file - 会话文件。
 * @returns 租约文件路径。
 */
function leasePathOf(file: string): string {
  return `${file}.lease`
}

/**
 * 判断进程是否还活着。
 * @param pid - 进程 id。
 * @returns 存活（或存在但不可探测）时为 true。
 */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * 读租约里的持有者 pid。
 * @param lease - 租约文件。
 * @returns pid；读不到、为空或形状不对时为 undefined。
 */
async function readLeaseHolder(lease: string): Promise<number | undefined> {
  const raw = await readFile(lease, 'utf8').catch(() => undefined)
  if (raw === undefined) return undefined
  const pid = Number(raw.trim())
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined
}

/**
 * 取一个会话文件的生命周期租约。
 *
 * 租约与「每行一把锁」的区别：锁串行化字节，租约仲裁编号权。持有者还活着时第二个
 * 进程直接失败；持有者已经退出才接管，且接管前重读确认记录没被换过。刚创建、还没
 * 写 pid 的文件不是陈旧租约，短暂重试而不是抢走。
 * @param sessionId - 会话 id。
 * @param home - harness home。
 * @param lease - 租约文件。
 * @returns 拿到租约时 resolve。
 */
async function acquireLease(sessionId: string, home: string, lease: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    let handle: FileHandle | undefined
    try {
      handle = await open(lease, 'wx', 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const holder = await readLeaseHolder(lease)
      if (holder === undefined) {
        // 刚创建还没写 pid：等它写完，不抢。
        await new Promise((resolve) => setTimeout(resolve, 20))
        continue
      }
      if (holder === process.pid) {
        // 归属表说无人持有，磁盘租约却写着本进程：这个进程里有实例漏了登记。
        throw new SessionWriteConflictError(
          sessionId,
          home,
          holder,
          'the on-disk lease names this process but no instance claims it in the writer table',
        )
      }
      if (isAlive(holder)) {
        throw new SessionWriteConflictError(sessionId, home, holder, `held by a live process (pid ${holder})`)
      }
      const again = await readLeaseHolder(lease)
      if (again !== holder) continue
      await unlink(lease)
      continue
    }
    try {
      await handle.writeFile(`${process.pid}\n`, 'utf8')
    } finally {
      await handle.close()
    }
    return
  }
  throw new Error(`could not acquire the session writer lease at ${lease}`)
}

/**
 * 释放自己持有的租约；记录已不是自己的 pid 时保留（可能已被接管）。
 * @param lease - 租约文件。
 * @returns 释放完成时 resolve；删除失败时抛出。
 */
async function releaseLease(lease: string): Promise<void> {
  const holder = await readLeaseHolder(lease)
  if (holder === undefined || holder !== process.pid) return
  const again = await readLeaseHolder(lease)
  if (again !== process.pid) return
  try {
    await unlink(lease)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new Error(`session writer lease release failed: ${lease}`, { cause: error })
  }
}

/**
 * 删除已经关闭的记录；持有租约时其他进程不能重新打开它。
 * @param home - harness home。
 * @param sessionId - 会话 id。
 * @returns 文件已删除；若租约清理失败，返回该原因。
 */
export async function deleteSavedSession(home: string, sessionId: string): Promise<{ cleanupError?: string }> {
  const file = sessionFile(home, assertSessionId(sessionId))
  const lease = leasePathOf(file)
  await acquireLease(sessionId, home, lease)
  try {
    await unlink(file)
  } catch (error) {
    try {
      await releaseLease(lease)
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `session deletion and lease cleanup failed: ${String(error)}; ${String(cleanupError)}`)
    }
    throw error
  }
  // 文件删除已经发生，租约清理失败不能把实际删除折算成“未删除”。
  try {
    await releaseLease(lease)
    return {}
  } catch (error) {
    return { cleanupError: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 更新未打开会话的头，使用与会话运行时相同的写租约。
 * @param home - harness home。
 * @param sessionId - 会话 id。
 * @param meta - 要合并的元数据。
 */
export async function updateSavedSessionMeta(home: string, sessionId: string, meta: Partial<SessionMeta>): Promise<void> {
  const file = sessionFile(home, assertSessionId(sessionId))
  const lease = leasePathOf(file)
  await acquireLease(sessionId, home, lease)
  try {
    await rewriteHeader(file, meta)
  } finally {
    await releaseLease(lease)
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

  /** 本实例在写权归属表里的身份标记；穿过 cordis 的 service Proxy 仍然稳定。 */
  private readonly claimToken: object = {}

  /** 租约释放失败的累计次数。 */
  private leaseReleaseFailures = 0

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
      await this.releaseAll()
    }, 'sessionPersistence.release()')
  }

  /**
   * 租约释放失败的累计次数。
   *
   * 租约删不掉时归属表项会留着（宁可让下一个打开者当场失败，也不让一条没人持有
   * 的会话文件被第二个写者接管）；这个计数让「有没有释放不掉」在事后查得到。
   */
  get releaseFailures(): number {
    return this.leaseReleaseFailures
  }

  /**
   * 释放本实例仍持有的全部写权：先删磁盘租约，成功后才撤归属表与 record。
   *
   * 顺序是有意的：租约删不掉时归属表项必须留着，否则下一个打开者会以为无人持有、
   * 重新取租约，然后读到一个 pid 仍是本进程的租约并卡在那里。record 同时从注册表
   * 移除并 detach——写权已经交出去了，它不能再追加。
   */
  private async releaseAll(): Promise<void> {
    for (const sessionId of [...this.files.keys()]) {
      const key = writerKey(this.home, sessionId)
      if (writers.get(key)?.token !== this.claimToken) continue
      const state = this.files.get(sessionId)
      if (state === undefined) continue
      try {
        await releaseLease(leasePathOf(state.file))
      } catch (error) {
        this.leaseReleaseFailures += 1
        process.emitWarning(
          error instanceof Error ? error : new Error(String(error)),
          'session persistence lease release failed',
        )
        continue
      }
      writers.delete(key)
      this.files.delete(sessionId)
      this.ctx.records.remove(brandString<RecordId>(sessionId))
    }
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
   * 追加一行；失败时截回已提交长度。
   *
   * 这里不加文件锁：写权由生命周期租约保证唯一，持有租约的实例内部又由 `state.chain`
   * 串行化，所以同一时刻只有一个写者。每行再取一次锁只会在一个已经独占的临界区里
   * 多出两次文件系统往返，还会把「租约被绕过」变成静默的串行而不是明面的冲突。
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
    let handle: FileHandle
    try {
      handle = await open(state.file, 'a')
    } catch (error) {
      // 打开就失败：一个字节都没写，文件没变，不需要回退。
      throw new SessionCommitError(sessionId, seq, error)
    }
    try {
      // 自己循环补短写：write 可能只写一部分而不报错，留下的半行会与下一行粘在一起。
      const buffer = Buffer.from(line, 'utf8')
      let offset = 0
      while (offset < buffer.length) {
        const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset)
        offset += bytesWritten
      }
      await handle.close()
      state.committedLength += bytes
    } catch (error) {
      // 截回已提交长度：这一行要么完整可见，要么完全不可见。截断也失败时文件状态
      // 未知，继续写只会造出重复 seq 或粘行。
      try {
        await truncate(state.file, state.committedLength)
      } catch (rollbackError) {
        throw new RecordPoisonedError(brandString<RecordId>(sessionId), { cause: rollbackError })
      }
      throw new SessionCommitError(sessionId, seq, error)
    }
  }

  /**
   * 打开一个会话；给定 id 且文件存在时恢复，否则新建。
   *
   * 写权是这里的第一道门：一个文件同一时刻只有一个写者。第二个实例 `open()` 同一个
   * id 会当场失败，除非显式给出 `options.takeOver`（本进程内当前持有者），由
   * {@link handOver} 把 record 与写权一起交过来。
   *
   * `options.mustExist` 是 resume 指定具体 id 时的守卫：文件不存在就报错，
   * 不新建一个同 id 的空会话。
   * @param sessionId - 可选的会话 id。
   * @param options - 打开选项。
   * @returns 打开的会话。
   */
  async open(sessionId?: string, options: OpenSessionOptions = {}): Promise<OpenedSession> {
    const id = sessionId === undefined ? newSessionId() : assertSessionId(sessionId)
    const key = writerKey(this.home, id)
    const claim = writers.get(key)
    if (claim?.token === this.claimToken) {
      const mine = this.ctx.records.get(brandString<RecordId>(id))
      if (mine === undefined) {
        throw new Error(`session "${id}" is owned by this persistence instance but its record is gone`)
      }
      return { record: mine, sessionId: id, created: false }
    }
    if (claim !== undefined) {
      // 认的是身份标记而不是引用：cordis 每次取到的 service 都是一个新的 Proxy，
      // 按引用比较会把「同一个持有者」判成「另一个实例」。
      const takeOver = options.takeOver as SessionPersistence | undefined
      if (takeOver?.claimToken !== claim.token) {
        throw new SessionWriteConflictError(
          id,
          this.home,
          process.pid,
          'it is open in another persistence instance of this process; pass takeOver to hand the '
          + 'session over instead of opening a second writer',
        )
      }
      await claim.instance.handOver(id, this)
      const adopted = this.ctx.records.get(brandString<RecordId>(id))
      if (adopted === undefined) {
        throw new Error(`taking over session "${id}" did not leave a record in this context`)
      }
      return { record: adopted, sessionId: id, created: false }
    }
    const stray = this.ctx.records.get(brandString<RecordId>(id))
    if (stray !== undefined) {
      // 纯内存 record 不能被当成已打开的会话交出去：它的事件从来不会落盘，
      // 认领它等于把「没有持久化」伪装成「已经持久化」。
      if (!stray.isDurable) {
        throw new Error(
          `record "${id}" already exists as a memory-only record; refusing to adopt it as session "${id}"`,
        )
      }
      throw new SessionWriteConflictError(
        id,
        this.home,
        process.pid,
        'a durable record with this id is registered but no instance claims its write ownership',
      )
    }
    const file = sessionFile(this.home, id)
    await mkdir(join(this.home, 'sessions'), { recursive: true })
    await acquireLease(id, this.home, leasePathOf(file))
    try {
      return await this.openOwned(id, file, options)
    } catch (error) {
      // 半途失败：归属表、文件状态与租约一起撤回，不留一个没人能写的会话。
      this.files.delete(id)
      if (writers.get(key)?.token === this.claimToken) writers.delete(key)
      await releaseLease(leasePathOf(file)).catch(() => {})
      throw error
    }
  }

  /**
   * 租约到手之后的部分：读文件、必要时重写、登记归属并恢复 record。
   * @param id - 会话 id。
   * @param file - 会话文件。
   * @param options - 打开选项。
   * @returns 打开的会话。
   */
  private async openOwned(id: string, file: string, options: OpenSessionOptions): Promise<OpenedSession> {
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
    writers.set(writerKey(this.home, id), { token: this.claimToken, instance: this })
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
   * 把一个会话的写权交给本进程内的另一个实例。
   *
   * 交接排在串行链上：此前入队的提交全部走完之后才换归属。record 实例本身过去
   * （带着已提交的日志与 seq），只有 store 与提交端口改绑，所以新持有者从当前长度
   * 接着编号，不会出现两份各自编号的日志。磁盘租约不动——同进程交接 pid 相同。
   * @param sessionId - 要交出的会话 id。
   * @param to - 接收写权的实例；必须是同一个 home 的另一个实例。
   * @returns 交接完成时 resolve。
   */
  async handOver(sessionId: string, to: SessionPersistenceService): Promise<void> {
    const key = writerKey(this.home, sessionId)
    if (writers.get(key)?.token !== this.claimToken) {
      throw new Error(`session "${sessionId}" is not held by this persistence instance`)
    }
    // cordis 的 service 是 Proxy，instanceof 在这里不可靠；用实例自己的身份标记认。
    const target = to as SessionPersistence
    if (target === this || typeof target.claimToken !== 'object' || target.claimToken === null) {
      throw new Error('handOver needs another JSONL session persistence instance')
    }
    if (target.home !== this.home) {
      throw new Error(
        `cannot hand session "${sessionId}" from home "${this.home}" to a different home "${target.home}"`,
      )
    }
    const state = this.files.get(sessionId)
    if (state === undefined) {
      throw new Error(`session "${sessionId}" has no file state in this persistence instance`)
    }
    const record = this.ctx.records.get(brandString<RecordId>(sessionId))
    if (record === undefined) {
      throw new Error(`session "${sessionId}" has no record in this context`)
    }
    await state.chain
    const next: FileState = {
      file: state.file,
      committedLength: (await stat(state.file)).size,
      chain: Promise.resolve(),
    }
    this.files.delete(sessionId)
    writers.set(key, { token: target.claimToken, instance: target })
    target.files.set(sessionId, next)
    // 先换端口再登记：登记之后本 context 就能按 id 查到这条 record，端口必须已经是
    // 新持有者的，否则一次抢在 rebind 之前的 append 会写进旧持有者的状态。
    target.ctx.records.adopt(record)
    await record.rebind(target.ctx.records, { kind: 'durable', commit: target.commitOf(sessionId, next) })
    // 旧注册表只忘掉它，不能 detach：这条 record 现在归新持有者写。
    this.ctx.records.forget(record)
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
   *
   * 没有写权就没有 header 的改写权：会话不在本实例手里时直接失败，而不是绕过租约
   * 去整文件替换一个别人正在写的文件。
   * @param sessionId - 会话 id。
   * @param patch - 要覆盖的字段。
   */
  private async mutateMeta(sessionId: string, patch: Partial<SessionMeta>): Promise<void> {
    const state = this.files.get(sessionId)
    if (state === undefined) {
      throw new Error(`session "${sessionId}" is not held by this persistence instance`)
    }
    const file = state.file
    // 前一次操作失败不该拦住这一次：排队只保证先后，不承担失败传播。
    const next = state.chain.catch(() => {}).then(async () => {
      await rewriteHeader(file, patch)
      state.committedLength = (await stat(file)).size
    })
    // 链上留的这份只用于排下一次操作：它不是任何调用方的结果，所以它自己的拒绝
    // 必须先被消化，否则一次失败就会变成无人处理的拒绝，把整个宿主带走。
    state.chain = next.catch(() => {})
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
