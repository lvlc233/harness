/**
 * TUI 的 capability 投影层：连 record daemon、接入本壳、把 daemon 事实压成文本行。
 *
 * 这个模块不拥有状态，也不建 host：事实全部在 daemon 拥有的 record 里，TUI
 * 只通过本地 HTTP 读写，并把答案写成文本。五条边界：
 *
 * - 一个 home 只有一个 daemon（独立 hostd）；TUI 用 `<home>/records/daemon.json`
 *   发现它，没有就明确失败，不在自己进程里再起一个写者；
 * - 启动只 attach，不结算别的壳的 preview；租约到期由 daemon 依时钟 append 结算；
 * - keep/confirm 只认宿主签发的一次性手势 token：keep 先取 keep token 再带 token
 *   保留，确认动作先 invoke 拿 pending 再取 confirm token；`--yes`/body actor 都
 *   不能生成或替代 token；
 * - holder 定时心跳；daemon 重启或不再认识本壳时重读发现文件、重新 attach 再重试
 *   一次请求，403/手势错误原样显示，不重试；
 * - 退出只 detach 本壳，daemon 由宿主进程拥有。
 *
 * @module @new-harness/tui/capability
 */

import { resolve } from 'node:path'
import {
  CapabilityHostError,
  connectCapabilityDaemon,
  discoverCapabilityDaemon,
} from '@new-harness/capability-runtime'
import type {
  ActivationRecord,
  AttachResult,
  CapabilityActionReceipt,
  CapabilityCatalogEntry,
  CapabilityDaemonClient,
  CapabilityClientState,
  SettlementRow,
} from '@new-harness/capability-runtime'
import type { Harness } from '@new-harness/base'
import { PAUSED_NOTICE, waitForWritable } from './lease.ts'
import { CAPABILITY_USAGE, capabilityExpiry, capabilityLabel, clockText } from './app.ts'
import type {
  CapabilityActivationLine,
  CapabilityCatalogLine,
  CapabilityCommand,
  CapabilityNote,
  CapabilitySettlementLine,
  CapabilityView,
} from './app.ts'

/** holder 心跳间隔（毫秒）。hostd 对 45 秒没有心跳的 holder 收敛；TUI 取三分之一。 */
const HEARTBEAT_MS = 15_000

/** 一次文本命令的结果：新的 daemon 快照与要追加的输出行。 */
export interface CapabilityCommandResult {
  /** 命令结束后从 daemon 重读的事实。 */
  readonly view: CapabilityView
  /** 要写进对话区的文本行。 */
  readonly notes: readonly CapabilityNote[]
}

/** 最近一次 holder 心跳的结果；给诊断与证据读，不参与文本 UI。 */
export interface HeartbeatStatus {
  /** 本壳的 holder 标识。 */
  readonly holderId: string
  /** 最近一次成功心跳时宿主返回的时间（毫秒）；还没成功过时省略。 */
  readonly lastBeatAt?: number
  /** 最近一次失败的原文；下一次成功后清掉。 */
  readonly lastError?: string
  /** 事件流最近一次错误；成功后不清，直到下一次事件连接成功。 */
  readonly eventError?: string
}

/**
 * TUI 面前的一份 capability daemon。
 *
 * 它绑定一个 harness（会话 id 与 home 来自它）和一条 holder 身份；`close()`
 * 负责 detach，壳退出时由 `runTui()` 的 finally 调用。
 */
export interface TuiCapability {
  /** 本壳在 daemon 里的 holder 标识；detach 结算 preview 时用它区分归属。 */
  readonly holderId: string
  /** 启动时 attach 收敛出的结算行；首帧前写进对话区。 */
  readonly openedNotes: readonly CapabilityNote[]
  /**
   * 重读一次 daemon 事实。
   * @returns 当前快照。
   */
  view(): Promise<CapabilityView>
  /**
   * 订阅 daemon 事件；事件到达时壳应重读 view 并重绘。
   * @param listener - 有变化时调用。
   * @returns 取消订阅。
   */
  onEvent(listener: () => void): () => void
  /**
   * 执行一条文本命令。
   * @param command - 已解析的命令。
   * @returns 命令输出与新的快照。
   */
  execute(command: CapabilityCommand): Promise<CapabilityCommandResult>
  /**
   * 最近一次 holder 心跳的状态。
   * @returns holder、最近成功时间与失败原文。
   */
  heartbeat(): HeartbeatStatus
  /**
   * 执行一次需要确认的能力动作：invoke 拿 pending 确认，取 confirm 手势，再带 token 确认。
   *
   * 确认 token 绑定 record/activation/action/args；换激活或换参数由宿主拒绝，
   * 这里只负责按契约取 token 并带上，不自己判断归属。
   * @param actionId - 动作 id。
   * @param args - 动作参数。
   * @param activationId - 动作所属激活。
   * @returns 动作回执；调用方按 status 与 error 显示。
   */
  confirmAction(actionId: string, args: Record<string, unknown>, activationId: string): Promise<CapabilityActionReceipt>
  /**
   * 离开 daemon：detach（结算本壳的 preview）。daemon 由宿主进程拥有，本壳不关它。
   * @returns 关闭完成。
   */
  close(): Promise<void>
}

/**
 * 判断错误是不是 home 冻结门：`409 home-freezing` / `home-frozen`。
 *
 * 冻结期间宿主拒绝一切 home 写；这不是失败，是升级在进行。壳显示暂停写、
 * 等解冻后重试一次，不能把消息丢掉。
 * @param error - 捕获到的值。
 * @returns 是冻结门错误时为 true。
 */
function isHomePaused(error: unknown): boolean {
  if (!(error instanceof CapabilityHostError)) return false
  const code = error.code as string
  return code === 'home-frozen' || code === 'home-freezing'
}

/**
 * 把一条激活记录压成 TUI 行。
 * @param record - daemon 记录。
 * @param title - 能力目录给出的标题；目录里没有时省略。
 * @returns 投影行。
 */
function activationLine(record: ActivationRecord, title: string | undefined): CapabilityActivationLine {
  return {
    id: record.id,
    capabilityId: record.capabilityId,
    ...(title === undefined ? {} : { title }),
    status: record.status === 'active' ? 'active' : 'preview',
    scope: record.scope,
    target: record.target,
    ...(record.expiresAt === undefined ? {} : { expiresAt: record.expiresAt }),
    ...(record.leaseEnd === undefined
      ? {}
      : {
        leaseEnd: {
          outcome: record.leaseEnd.outcome,
          at: record.leaseEnd.at,
          actor: record.leaseEnd.actor,
          reason: record.leaseEnd.reason,
        },
      }),
  }
}

/**
 * 把一条结算结果压成 TUI 行。
 * @param row - daemon 结算结果。
 * @param title - 能力标题；目录里没有时省略。
 * @returns 投影行。
 */
function settlementLine(row: SettlementRow, title: string | undefined): CapabilitySettlementLine {
  return {
    activationId: row.activationId,
    capabilityId: row.capabilityId,
    ...(title === undefined ? {} : { title }),
    outcome: row.outcome,
    at: row.at,
    actor: row.actor,
    reason: row.reason,
  }
}

/**
 * 取能力目录的标题索引。
 * @param catalog - daemon 给出的能力目录。
 * @returns capabilityId → title。
 */
function titlesOf(catalog: readonly CapabilityCatalogEntry[]): ReadonlyMap<string, string> {
  return new Map(catalog.map((capability) => [capability.id, capability.title]))
}

/**
 * 能力目录投影：壳只显示 id、标题、描述与动作名，不显示布局。
 * @param catalog - daemon 给出的能力目录。
 * @returns 目录行。
 */
function catalogLines(catalog: readonly CapabilityCatalogEntry[]): readonly CapabilityCatalogLine[] {
  return catalog.map((capability) => ({
    id: capability.id,
    title: capability.title,
    description: capability.description,
    actions: capability.actions.map((action) => ({ id: action.id, title: action.title })),
  }))
}

/**
 * 把结算结果按结局计数。
 * @param rows - 结算行。
 * @returns 结局 → 条数。
 */
function outcomeCounts(rows: readonly CapabilitySettlementLine[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(row.outcome, (counts.get(row.outcome) ?? 0) + 1)
  return counts
}

/**
 * 把结局计数压成 `expired 1, detached 2` 这样的文本。
 * @param counts - 结局计数。
 * @returns 文本；没有结算时是 `none`。
 */
function describeOutcomes(counts: ReadonlyMap<string, number>): string {
  if (counts.size === 0) return 'none'
  return [...counts.entries()].map(([outcome, count]) => `${outcome} ${count}`).join(', ')
}

/**
 * active 行的保留归属片段；keep 的 actor 与时间来自记录上的 `leaseEnd`。
 * @param row - 激活投影。
 * @returns 例如 ` kept by user at 15:04`，或空串。
 */
function keptSuffix(row: CapabilityActivationLine): string {
  const end = row.leaseEnd
  if (end === undefined) return ''
  return ` kept by ${end.actor} at ${clockText(end.at)}`
}

/**
 * 写一行能力输出。
 * @param text - 正文。
 * @param severity - 成功或失败。
 * @returns 输出行。
 */
function note(text: string, severity: 'info' | 'error' = 'info'): CapabilityNote {
  return { text, severity }
}

/**
 * 把 daemon 拒绝或异常翻成一行可读文本。
 * @param error - 捕获到的值。
 * @returns 例如 `keep-requires-user: only a user can keep a preview`。
 */
function describeCapabilityError(error: unknown): string {
  if (error instanceof CapabilityHostError) return `${error.code}: ${error.message}`
  return error instanceof Error ? error.message : String(error)
}

/**
 * 列出当前快照：能力目录、active、preview、结算计数与接入的壳。
 * @param view - daemon 快照。
 * @returns 输出行。
 */
function listNotes(view: CapabilityView): readonly CapabilityNote[] {
  const notes: CapabilityNote[] = []
  if (view.catalog.length === 0) notes.push(note('catalog: no capabilities loaded'))
  for (const capability of view.catalog) {
    notes.push(note(`catalog: ${capability.id} — ${capability.title} · ${capability.actions.length} action(s)`))
  }
  notes.push(note(view.active.length === 0 ? 'active: none' : `active: ${view.active.length}`))
  for (const row of view.active) {
    notes.push(note(`active ${row.id} ${capabilityLabel(row)} ${row.scope}:${row.target}${keptSuffix(row)}`))
  }
  notes.push(note(view.previews.length === 0 ? 'preview: none' : `preview: ${view.previews.length}`))
  for (const row of view.previews) {
    notes.push(note(`preview ${row.id} ${capabilityLabel(row)} ${row.scope}:${row.target}${capabilityExpiry(row)}`))
  }
  notes.push(note(view.settlements.length === 0
    ? 'settled: none'
    : `settled: ${describeOutcomes(outcomeCounts(view.settlements))} · /cap settled for rows`))
  notes.push(note(`attached: ${view.attached.length === 0 ? 'none' : view.attached.join(', ')}`))
  return notes
}

/** `/cap settled` 一次最多列出的结算行数；更多的折成一行计数。 */
export const SETTLED_LINES = 20

/**
 * 列出结算结果，最新的在前；含到期结束。
 * @param view - daemon 快照。
 * @returns 输出行。
 */
function settledNotes(view: CapabilityView): readonly CapabilityNote[] {
  if (view.settlements.length === 0) return [note('settled: none')]
  const newestFirst = [...view.settlements].reverse()
  const shown = newestFirst.slice(0, SETTLED_LINES)
  const notes = shown.map((row) => note(
    `${row.outcome} ${row.activationId} ${capabilityLabel(row)}`
      + ` at ${clockText(row.at)} by ${row.actor} (${row.reason})`,
  ))
  const hidden = newestFirst.length - shown.length
  if (hidden > 0) notes.push(note(`… +${hidden} more settlement(s)`))
  return notes
}

/**
 * 启动收敛行的文本：attach 时 daemon 结算掉的到期租约。
 * @param row - 结算结果。
 * @param title - 能力标题。
 * @returns 输出行。
 */
function openingNote(row: SettlementRow, title: string | undefined): CapabilityNote {
  const label = capabilityLabel({ capabilityId: row.capabilityId, ...(title === undefined ? {} : { title }) })
  const verdict = row.outcome === 'kept' ? 'kept' : 'ended without keeping'
  return note(`startup: ${label} preview ${verdict} · ${row.outcome}/${row.actor} (${row.reason}) at ${clockText(row.at)}`)
}

/**
 * 把 daemon 快照映射成 TUI 视图。
 * @param state - daemon 快照。
 * @returns TUI 视图。
 */
function viewOf(state: CapabilityClientState): CapabilityView {
  const titles = titlesOf(state.catalog)
  return {
    serverTime: state.serverTime,
    leaseMs: state.leaseMs,
    attached: state.attached,
    catalog: catalogLines(state.catalog),
    active: state.active.map((record) => activationLine(record, titles.get(record.capabilityId))),
    previews: state.previews.map((record) => activationLine(record, titles.get(record.capabilityId))),
    settlements: state.settlements.map((row) => settlementLine(row, titles.get(row.capabilityId))),
  }
}

/**
 * 连上本 home 的 record daemon 并接入本壳。
 *
 * daemon 由拥有这个 home 的宿主进程管理；TUI 不创建它，所以启动既不会结算
 * 别的壳的 preview，也不会产生第二个写者。没有 daemon 时这里明确失败。
 *
 * @param harness - 已组装的 harness；会话 id 与 home 来自它。
 * @param holderId - 壳标识；省略时用 `tui:<pid>`。
 * @returns 已接入的 daemon 投影。
 */
export async function openTuiCapability(harness: Harness, holderId?: string): Promise<TuiCapability> {
  const home = resolve(harness.home)
  const discovery = await discoverCapabilityDaemon(home)
  if (discovery === undefined) {
    throw new Error(
      `no capability record daemon is running for ${home}; start new-harness-hostd (or npm run web:serve with HARNESS_DIST set) and retry`,
    )
  }
  const holder = holderId ?? `tui:${process.pid}`
  let client: CapabilityDaemonClient = connectCapabilityDaemon({ url: discovery.url })
  let relinking: Promise<AttachResult> | undefined
  let stopEvents: (() => void) | undefined
  let dirty = true
  let cachedView: CapabilityView | undefined
  let lastEventError: string | undefined
  const eventListeners = new Set<() => void>()
  /** 订阅事件流；事件到达时标脏并通知界面重读。 */
  const subscribe = (target: CapabilityDaemonClient): void => {
    stopEvents?.()
    stopEvents = target.events(() => {
      dirty = true
      for (const listener of eventListeners) listener()
    }, (error) => {
      lastEventError = error.message
    })
  }
  subscribe(client)

  /**
   * 在当前地址上接入本壳。
   * @param target - 当前客户端。
   * @returns 接入结果。
   */
  const attachNow = async (target: CapabilityDaemonClient): Promise<AttachResult> => await target.attach({ holderId: holder })

  /**
   * 重新接上 daemon：先在当前地址上 attach（daemon 还活着、只是不再认识本壳），
   * 地址不通时重读 `<home>/records/daemon.json` 换地址再 attach。并发调用共用一次恢复。
   * @returns 本次接入结果。
   */
  const relink = async (): Promise<AttachResult> => {
    if (relinking !== undefined) return await relinking
    const run = (async (): Promise<AttachResult> => {
      try {
        return await attachNow(client)
      } catch (error) {
        if (!(error instanceof CapabilityHostError) || error.code !== 'daemon-unavailable') throw error
      }
      const again = await discoverCapabilityDaemon(home)
      if (again === undefined) {
        throw new CapabilityHostError(
          'daemon-unavailable',
          `capability record daemon for ${home} is offline; start the host and retry`,
        )
      }
      const next = connectCapabilityDaemon({ url: again.url })
      const result = await attachNow(next)
      client = next
      subscribe(next)
      return result
    })()
    relinking = run
    try {
      return await run
    } finally {
      relinking = undefined
    }
  }

  /**
   * 发一次请求；daemon 不可达或不再认识本壳时恢复一次再重试。
   *
   * 403/手势错误不重试：那是宿主的明确决定，原文交给调用方显示。
   * @param task - 对客户端的一次调用。
   * @returns 调用结果。
   */
  const withClient = async <T>(task: (target: CapabilityDaemonClient) => Promise<T>): Promise<T> => {
    try {
      return await task(client)
    } catch (error) {
      if (!(error instanceof CapabilityHostError)) throw error
      if (error.code !== 'daemon-unavailable' && error.code !== 'holder-not-attached') throw error
      await relink()
      return await task(client)
    }
  }

  const attached = await (async (): Promise<AttachResult> => {
    try {
      return await attachNow(client)
    } catch (error) {
      if (!(error instanceof CapabilityHostError) || error.code !== 'daemon-unavailable') throw error
      return await relink()
    }
  })()
  const initial = await withClient(async (target) => await target.state(harness.sessionId))
  const titles = titlesOf(initial.catalog)

  // 首帧只播报这次 attach 真正结算出来的行；历史结算留给 /cap settled。
  const openedNotes: CapabilityNote[] = attached.settlements.map((row) => openingNote(row, titles.get(row.capabilityId)))

  const readView = async (): Promise<CapabilityView> => {
    if (!dirty && cachedView !== undefined) return cachedView
    const next = viewOf(await withClient(async (target) => await target.state(harness.sessionId)))
    cachedView = next
    dirty = false
    return next
  }

  // holder 心跳：daemon 活着就定时续命；失败不退出界面，记下原文，下个周期继续。
  let lastBeatAt: number | undefined
  let lastHeartbeatError: string | undefined
  const beat = async (): Promise<void> => {
    try {
      const response = await withClient(async (target) => await target.heartbeat({ holderId: holder }))
      lastBeatAt = response.serverTime
      lastHeartbeatError = undefined
    } catch (error) {
      lastHeartbeatError = describeCapabilityError(error)
    }
  }
  const heartbeatTimer = setInterval(() => {
    void beat()
  }, HEARTBEAT_MS)
  heartbeatTimer.unref()

  /**
   * 找出 keep/cancel 的目标预览。
   *
   * 显式 id 原样交给 daemon；省略时只接受当前会话里唯一的一条 preview，0 条或
   * 多条都明确拒绝，不替用户挑一条。
   * @param explicit - 用户给的激活 id。
   * @returns 目标 id 或拒绝说明。
   */
  const targetPreview = async (explicit: string | undefined): Promise<{ readonly id: string } | { readonly refusal: string }> => {
    if (explicit !== undefined) return { id: explicit }
    const live = await withClient(async (target) => await target.previews({ scope: 'conversation', target: harness.sessionId }))
    if (live.length === 0) {
      return { refusal: 'no live preview in this conversation; run /cap preview <id> first' }
    }
    if (live.length > 1) {
      return {
        refusal: `more than one live preview in this conversation (${live.map((record) => record.id).join(', ')}); pass an activation id`,
      }
    }
    const only = live[0]
    return only === undefined ? { refusal: 'no live preview in this conversation' } : { id: only.id }
  }

  const execute = async (command: CapabilityCommand, retried = false): Promise<CapabilityCommandResult> => {
    const notes: CapabilityNote[] = []
    try {
      if (command.kind === 'preview') {
        const record = await withClient(async (target) => await target.preview({
          capabilityId: command.capabilityId,
          holderId: holder,
          scope: 'conversation',
          target: harness.sessionId,
          createdBy: 'user',
        }))
        const current = titlesOf((await withClient(async (target) => await target.state(harness.sessionId))).catalog)
        const line = activationLine(record, current.get(record.capabilityId))
        notes.push(note(`preview started: ${line.id} ${capabilityLabel(line)}${capabilityExpiry(line)}`))
      } else if (command.kind === 'keep') {
        const target = await targetPreview(command.activationId)
        if ('refusal' in target) {
          notes.push(note(target.refusal, 'error'))
        } else {
          // 保留必须带用户手势凭证：先让宿主签发 keep token，再拿 token 保留；
          // keep 的主体只来自 token，壳不传 actor。
          const gesture = await withClient(async (client) => await client.gesture({
            kind: 'keep',
            recordId: harness.sessionId,
            activationId: target.id,
          }))
          const kept = await withClient(async (client) => await client.keep({ id: target.id, token: gesture.token }))
          const current = titlesOf((await withClient(async (client) => await client.state(harness.sessionId))).catalog)
          notes.push(note(`kept: ${kept.id} ${capabilityLabel(activationLine(kept, current.get(kept.capabilityId)))} is now active`))
        }
      } else if (command.kind === 'cancel') {
        const target = await targetPreview(command.activationId)
        if ('refusal' in target) {
          notes.push(note(target.refusal, 'error'))
        } else {
          const cancelled = await withClient(async (client) => await client.cancel({ id: target.id, actor: 'user' }))
          const current = titlesOf((await withClient(async (client) => await client.state(harness.sessionId))).catalog)
          notes.push(note(`cancelled: ${cancelled.id} ${capabilityLabel(activationLine(cancelled, current.get(cancelled.capabilityId)))}`))
        }
      } else if (command.kind === 'list') {
        const view = await readView()
        return { view, notes: listNotes(view) }
      } else if (command.kind === 'settled') {
        const view = await readView()
        return { view, notes: settledNotes(view) }
      } else {
        return { view: await readView(), notes: CAPABILITY_USAGE.map((line) => note(line)) }
      }
    } catch (error) {
      if (!retried && isHomePaused(error)) {
        // 冻结是升级在进行，不是命令失败：显示暂停写，等解冻后重试一次同一命令。
        notes.push(note(PAUSED_NOTICE))
        try {
          await waitForWritable(home)
          const retriedResult = await execute(command, true)
          return { view: retriedResult.view, notes: [...notes, ...retriedResult.notes] }
        } catch (retryError) {
          notes.push(note(describeCapabilityError(retryError), 'error'))
        }
      } else {
        notes.push(note(describeCapabilityError(error), 'error'))
      }
    }
    return { view: await readView(), notes }
  }

  /**
   * 执行一次需要确认的能力动作：invoke 拿 pending 确认 → 取 confirm 手势 → 带 token 确认。
   *
   * 确认手势绑定 record/activation/action/args；换激活或换参数由宿主拒绝，这里
   * 不自己判断归属，只按契约取 token 并带上。
   * @param actionId - 动作 id。
   * @param args - 动作参数。
   * @param activationId - 动作所属激活。
   * @returns 动作回执；调用方按 status 与 error 显示。
   */
  const confirmAction = async (
    actionId: string,
    args: Record<string, unknown>,
    activationId: string,
  ): Promise<CapabilityActionReceipt> => await withClient(async (target) => {
    const receipt = await target.invoke(actionId, args, activationId)
    if (receipt.status !== 'confirmation_required') return receipt
    const promptToken = receipt.confirmation?.token
    if (promptToken === undefined) {
      throw new CapabilityHostError('gesture-invalid', 'the daemon asked for confirmation without a pending token')
    }
    const activation = await target.get(activationId)
    if (activation === undefined) {
      throw new CapabilityHostError('unknown-activation', `activation ${activationId} not found`)
    }
    const gesture = await target.gesture({
      kind: 'confirm',
      recordId: activation.scope === 'conversation' ? activation.target : harness.sessionId,
      activationId,
      actionId,
      args,
      promptToken,
    })
    return await target.confirm({ token: gesture.token, activationId })
  })

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    clearInterval(heartbeatTimer)
    stopEvents?.()
    try {
      // 只按 holder 结算本壳的 preview；daemon 与别的壳的记录不归这次退出处理。
      await withClient(async (target) => await target.detach({ holderId: holder }))
    } catch (error) {
      // daemon 不在了，它内存里的 holder 也不在了：没有可 detach 的对象。
      if (error instanceof CapabilityHostError && error.code === 'daemon-unavailable') return
      throw error
    }
  }

  return {
    holderId: holder,
    openedNotes,
    view: readView,
    onEvent: (listener) => {
      eventListeners.add(listener)
      return () => { eventListeners.delete(listener) }
    },
    execute,
    heartbeat: () => ({
      holderId: holder,
      ...(lastBeatAt === undefined ? {} : { lastBeatAt }),
      ...(lastHeartbeatError === undefined ? {} : { lastError: lastHeartbeatError }),
      ...(lastEventError === undefined ? {} : { eventError: lastEventError }),
    }),
    confirmAction,
    close,
  }
}
