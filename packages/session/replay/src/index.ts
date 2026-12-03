/**
 * 会话回放（校验模式）：从录制的 record 事件重建每一步的模型请求，并逐项报告
 * 它能不能被重建、为什么不能。
 *
 * 这一片只读日志、不发模型请求：`replayRequests()` 按 `request/header` +
 * `request/snapshot` 把每步请求拼回来，这里把它落到「轮 → 步」的报告上，再补
 * 五类校验：seq 严格递增、header/snapshot/step 三方配对、`toolCalls` 都有
 * `tool/result`、`turn/start` 都被 `turn/end` 收尾、事件在 JSON 层可读。
 * 每条 check 的 `detail` 都带 seq 与事件类型，失败时能直接定位到日志里的一行。
 *
 * 旧会话（没有 `request/header`）不抛异常：报告里给出可读的降级说明，`ok` 仍为
 * true——没有可校验的东西不等于校验失败。真实重放（重新发请求、对比回复）不在
 * 这一片；报告里的 `mode` 固定是 `verify`。
 *
 * @module @new-harness/session-replay
 */

import type { RecordEvent } from '@new-harness/record'
import { replayRequests } from '@new-harness/loop'
import type { ReplayedRequest } from '@new-harness/loop'
import { readSessionEvents } from '@new-harness/session-persistence-jsonl'
import { projectTurns } from '@new-harness/session-projection'
import type { TurnSummary } from '@new-harness/session-projection'

/**
 * 报告里的回放模式。
 *
 * 当前只有校验：重建每步请求并检查日志一致性，不重新发模型请求。真实重放会在
 * 后续切片里加进来，那时这个字段用来区分两种模式的报告。
 */
export type ReplayMode = 'verify'

/**
 * 一步重建出来的请求摘要。
 *
 * 请求本体不放进报告（system 文本与工具 schema 都可能很大）；报告只带计数与
 * 路由，需要完整请求时直接调 `replayRequests()`。
 */
export interface ReplayRequest {
  /** 1-based 轮次；轮外事件（第一条 `turn/start` 之前）记为 0。 */
  readonly turn: number
  /** 这一步在当轮里的序号，取自 `request/header.step`。 */
  readonly step: number
  /** 重建出的模型名，取自 `request/header.model`。 */
  readonly model?: string
  /** 重建出的请求里消息条数（含 system 消息）。 */
  readonly messageCount: number
  /** 这一步声明的工具数量。 */
  readonly toolCount: number
  /** 工具名，按 schema 顺序。 */
  readonly tools: readonly string[]
  /**
   * 这一步在日志里有没有配对的 `request/header`。
   *
   * `replayRequests()` 只返回 header 与 snapshot 都齐的步，所以今天恒为 true；
   * 缺 header 的步不会出现在 `requests` 里，而是由 `request/rebuild` 的
   * `detail` 点名。
   */
  readonly hasHeader: boolean
}

/** 一条校验项。 */
export interface ReplayCheck {
  /** 稳定的校验项 id，例如 `seq/monotonic`，供脚本按 id 取结果。 */
  readonly id: string
  /** 是否通过；`allowOpenTail` 放行的未闭合轮记为通过。 */
  readonly ok: boolean
  /** 人类可读的结论；失败时逐条点名 seq 与事件类型。 */
  readonly detail: string
}

/** 对日志内容的额外断言；任一条不满足记失败。 */
export interface ReplayExpectation {
  /** 期望的轮数；与实际投影出的轮数比较。 */
  readonly turns?: number
  /** 期望在日志里出现过的工具名；每个都必须被某次 `assistant/message.toolCalls` 请求过。 */
  readonly tools?: readonly string[]
}

/** `buildReplay()` 的选项。 */
export interface ReplayOptions {
  /** 报告里带的会话 id；纯函数调用方通常不传，`verifySession()` 会填。 */
  readonly sessionId?: string
  /** 是否放行没有 `turn/end` 的末尾轮；默认失败，打开后记 warning（`ok` 仍为 true）。 */
  readonly allowOpenTail?: boolean
  /** 额外的期望断言；不传就不产生 `expect/match` 这条 check。 */
  readonly expect?: ReplayExpectation
}

/** 一次校验回放的结果。 */
export interface ReplayReport {
  /** 会话 id；纯函数调用方没传时为 undefined。 */
  readonly sessionId?: string
  /** 回放模式；当前固定为 `verify`（只重建 + 校验，不重发请求）。 */
  readonly mode: ReplayMode
  /** 所有 check 是否都通过。 */
  readonly ok: boolean
  /** 按 `projectTurns()` 投影出的轮次摘要。 */
  readonly turns: readonly TurnSummary[]
  /** 每一步重建出的请求摘要，按日志顺序。 */
  readonly requests: readonly ReplayRequest[]
  /** 校验项，按固定顺序：seq、请求配对、工具配对、轮次闭合、可读性，最后是可选的 expect。 */
  readonly checks: readonly ReplayCheck[]
  /** 失败项的 `id: detail`，供 `--json` 之外的地方直接取用。 */
  readonly errors: readonly string[]
  /**
   * 可读的降级说明：这次报告没有覆盖什么、为什么。
   *
   * 例如旧会话没有生命周期事件时，轮次闭合与请求重建都无从校验；这些不是
   * 失败，但读报告的人需要知道哪个结论不成立。
   */
  readonly degraded: readonly string[]
}

/** 日志里的一个位置：用来在 check 的 detail 里点名「哪一轮、哪一步、哪条事件」。 */
interface EventMark {
  /** 事件 seq。 */
  readonly seq: number
  /** 1-based 轮次；轮外事件为 0。 */
  readonly turn: number
  /** 1-based 步号；轮次起点为 0。 */
  readonly step: number
}

/** 一次线性扫描得到的位置事实；所有 check 共用，避免各扫一遍日志。 */
interface Positions {
  /** 日志里有没有 `turn/start`；没有就按旧会话处理。 */
  readonly lifecycle: boolean
  /** 全部 `step/start`。 */
  readonly steps: readonly EventMark[]
  /** 全部 `request/header`。 */
  readonly headers: readonly EventMark[]
  /** 全部 `request/snapshot`。 */
  readonly snapshots: readonly EventMark[]
  /** 全部 `turn/start`。 */
  readonly turnStarts: readonly EventMark[]
  /** 没有 `turn/end` 的轮：被下一条 `turn/start` 或日志末尾收尾。 */
  readonly openTurns: readonly EventMark[]
  /** 没有打开轮可收的 `turn/end` 的 seq。 */
  readonly orphanEndSeqs: readonly number[]
  /** 全部 `assistant/message.toolCalls`。 */
  readonly toolCalls: readonly ToolCallMark[]
  /** 全部 `tool/result` 的 callId。 */
  readonly toolResultIds: ReadonlySet<string>
}

/** 一条被请求的工具调用。 */
interface ToolCallMark {
  /** 请求它的 callId；日志缺 id 时省略。 */
  readonly callId?: string
  /** 工具名。 */
  readonly name: string
  /** 请求它的 `assistant/message` 的 seq。 */
  readonly seq: number
  /** 它属于哪一轮。 */
  readonly turn: number
}

/** `replayRequests()` 的尝试结果：成功给重建结果，失败给可读原因。 */
interface ReplayedLog {
  /** 重建出的每一步；抛错时省略。 */
  readonly rebuilt?: readonly ReplayedRequest[]
  /** `replayRequests()` 拒绝日志的原因；成功时省略。 */
  readonly error?: string
}

/**
 * 取事件的 seq；缺失或非有限数时退回数组下标，保证报告里不会出现 `NaN`。
 * @param event - 一条事件。
 * @param index - 它在日志里的下标。
 * @returns 可打印的 seq。
 */
function seqAt(event: RecordEvent, index: number): number {
  return Number.isFinite(event.seq) ? event.seq : index
}

/**
 * 把错误与任意抛出的值压成单行文本。
 * @param error - 捕获到的值。
 * @returns 可直接写进 detail 的文本。
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 把一段文本压成单行并按上限截断，供报告里的输入摘要与列表使用。
 * @param text - 原始文本。
 * @param max - 最大字符数。
 * @returns 单行文本。
 */
function oneLine(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/**
 * 把一组条目拼成 detail 列表，超过上限时显示剩余条数。
 * @param items - 已格式化的条目。
 * @param max - 最多显示多少条。
 * @returns 逗号分隔的文本。
 */
function listed(items: readonly string[], max = 8): string {
  if (items.length <= max) return items.join('; ')
  return `${items.slice(0, max).join('; ')}; (+${items.length - max} more)`
}

/**
 * 描述一个位置：`turn 1 step 2 (seq 14)`。
 * @param mark - 位置。
 * @returns 单行描述。
 */
function describeMark(mark: EventMark): string {
  const step = mark.step > 0 ? ` step ${mark.step}` : ''
  return `turn ${mark.turn}${step} (seq ${mark.seq})`
}

/**
 * 线性扫一遍日志，收集所有 check 需要的位置事实。
 *
 * 轮次按 `turn/start` 递增；没有生命周期事件时退回按 `user/message` 递增。
 * 轮外事件（第一条轮起点之前）记 turn 0，不丢证据，也不参与轮次闭合判断。
 * @param events - 事件日志，按出现顺序。
 * @returns 位置事实。
 */
function scanPositions(events: readonly RecordEvent[]): Positions {
  const lifecycle = events.some((event) => event.type === 'turn/start')
  const steps: EventMark[] = []
  const headers: EventMark[] = []
  const snapshots: EventMark[] = []
  const turnStarts: EventMark[] = []
  const openTurns: EventMark[] = []
  const orphanEndSeqs: number[] = []
  const toolCalls: ToolCallMark[] = []
  const toolResultIds = new Set<string>()
  let turn = 0
  let step = 0
  let open: EventMark | undefined

  /**
   * 取某个别名字段里的步号；非有限数时按当前步号兜底。
   * @param value - 事件声明的步号。
   * @returns 可用的步号。
   */
  const stepOf = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : Math.max(step, 1)

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!
    const seq = seqAt(event, index)
    if (event.type === 'turn/start') {
      turn += 1
      step = 0
      if (open !== undefined) openTurns.push(open)
      const mark: EventMark = { seq, turn, step: 0 }
      open = mark
      turnStarts.push(mark)
      continue
    }
    if (event.type === 'turn/end') {
      if (open === undefined) orphanEndSeqs.push(seq)
      else open = undefined
      continue
    }
    if (event.type === 'user/message') {
      if (!lifecycle) {
        turn += 1
        step = 0
      }
      continue
    }
    if (event.type === 'step/start') {
      step = stepOf((event.data as { index?: unknown }).index)
      steps.push({ seq, turn, step })
      continue
    }
    if (event.type === 'request/header') {
      headers.push({ seq, turn, step: stepOf((event.data as { step?: unknown }).step) })
      continue
    }
    if (event.type === 'request/snapshot') {
      snapshots.push({ seq, turn, step: stepOf((event.data as { step?: unknown }).step) })
      continue
    }
    if (event.type === 'tool/result') {
      const callId = (event.data as { callId?: unknown }).callId
      if (typeof callId === 'string') toolResultIds.add(callId)
      continue
    }
    if (event.type === 'assistant/message') {
      const calls = (event.data as { toolCalls?: readonly { callId?: unknown; name?: unknown }[] }).toolCalls
      if (!Array.isArray(calls)) continue
      for (const call of calls) {
        const callId = call.callId
        toolCalls.push({
          ...(typeof callId === 'string' ? { callId } : {}),
          name: typeof call.name === 'string' ? call.name : 'tool',
          seq,
          turn,
        })
      }
    }
  }
  if (open !== undefined) openTurns.push(open)
  return {
    lifecycle,
    steps,
    headers,
    snapshots,
    turnStarts,
    openTurns,
    orphanEndSeqs,
    toolCalls,
    toolResultIds,
  }
}

/**
 * 校验 1：seq 严格递增且不重复。
 *
 * 重复、倒退、缺失都会破坏「按 seq 配对」的前提，各自点名到事件下标与类型。
 * @param events - 事件日志。
 * @returns 校验项。
 */
function checkSeqOrder(events: readonly RecordEvent[]): ReplayCheck {
  const problems: string[] = []
  const seen = new Map<number, number>()
  let previous: number | undefined
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!
    const seq = seqAt(event, index)
    const first = seen.get(seq)
    if (first !== undefined) {
      const earlier = events[first]!
      problems.push(
        `duplicate seq ${seq} at event #${index} (type "${event.type}") after event #${first} (type "${earlier.type}")`,
      )
      continue
    }
    seen.set(seq, index)
    if (previous !== undefined && seq <= previous) {
      problems.push(
        `seq ${seq} at event #${index} (type "${event.type}") is not greater than the previous seq ${previous}`,
      )
    }
    previous = seq
  }
  if (problems.length > 0) {
    return {
      id: 'seq/monotonic',
      ok: false,
      detail: `${problems.length} seq problem(s): ${listed(problems)}`,
    }
  }
  const first = events.length === 0 ? 0 : seqAt(events[0]!, 0)
  const last = events.length === 0 ? 0 : seqAt(events[events.length - 1]!, events.length - 1)
  return {
    id: 'seq/monotonic',
    ok: true,
    detail: `${events.length} event(s), seq ${first}..${last} strictly increasing`,
  }
}

/**
 * 校验 2：每个 `request/header` 都有可重建的请求，每个 step 都有请求。
 *
 * 三方对照 `request/header`、`request/snapshot`、`step/start`：`replayRequests()`
 * 拒绝日志时把它的原因原样记进 detail；数量对不上时点名缺请求的 step。
 * 旧会话没有任何 `request/header` 时退化为可读的成功说明。
 * @param positions - 位置事实。
 * @param replayed - `replayRequests()` 的尝试结果。
 * @returns 校验项。
 */
function checkRequests(positions: Positions, replayed: ReplayedLog): ReplayCheck {
  const id = 'request/rebuild'
  if (replayed.rebuilt === undefined) {
    return {
      id,
      ok: false,
      detail: `replayRequests() rejected the log: ${replayed.error ?? 'unknown error'}`,
    }
  }
  const rebuilt = replayed.rebuilt
  // 没有任何 request/snapshot：这份日志写在快照写入之前，没有可重建的证据。
  // 这是「旧」，不是「坏」——旧会话照旧给出可读结论，ok 仍为 true。
  if (positions.snapshots.length === 0) {
    if (positions.headers.length === 0) {
      return {
        id,
        ok: true,
        detail: `no request/header events (legacy session); ${positions.steps.length} step(s) recorded but no request can be rebuilt`,
      }
    }
    return {
      id,
      ok: true,
      detail: `${positions.headers.length} request/header event(s) but no request/snapshot events (session predates request snapshots); ${positions.steps.length} step(s) recorded and no request can be rebuilt`,
    }
  }

  const problems: string[] = []
  if (positions.headers.length !== rebuilt.length) {
    problems.push(
      `${positions.headers.length} request/header event(s) but ${rebuilt.length} rebuildable request(s)`,
    )
  }
  const rebuiltKeys = new Set<string>()
  for (let index = 0; index < rebuilt.length; index += 1) {
    const mark = positions.snapshots[index]
    const entry = rebuilt[index]!
    rebuiltKeys.add(`${mark?.turn ?? 0}/${entry.step}`)
  }
  const missingSteps = positions.steps.filter((mark) => !rebuiltKeys.has(`${mark.turn}/${mark.step}`))
  if (missingSteps.length > 0) {
    problems.push(
      `${missingSteps.length} step(s) without a rebuildable request: ${listed(missingSteps.map(describeMark))}`,
    )
  }
  if (problems.length > 0) {
    return { id, ok: false, detail: problems.join('; ') }
  }
  return {
    id,
    ok: true,
    detail: `${rebuilt.length} request(s) rebuilt from ${positions.headers.length} request/header event(s)`,
  }
}

/**
 * 把重建结果落到「轮 → 步」的摘要上。
 *
 * `replayRequests()` 按 `request/snapshot` 的出现顺序返回，所以第 i 条快照的
 * 轮次就是第 i 条重建结果的轮次。
 * @param positions - 位置事实。
 * @param rebuilt - 重建出的每一步。
 * @returns 请求摘要，顺序与日志一致。
 */
function replayRequestsOf(positions: Positions, rebuilt: readonly ReplayedRequest[]): readonly ReplayRequest[] {
  const headerKeys = new Set(positions.headers.map((header) => `${header.turn}/${header.step}`))
  const requests: ReplayRequest[] = []
  for (let index = 0; index < rebuilt.length; index += 1) {
    const entry = rebuilt[index]!
    const turn = positions.snapshots[index]?.turn ?? 0
    const tools = (entry.request.tools ?? []).map((tool) => tool.name)
    requests.push(Object.freeze({
      turn,
      step: entry.step,
      model: entry.request.route.model,
      messageCount: entry.request.messages.length,
      toolCount: tools.length,
      tools: Object.freeze(tools),
      hasHeader: headerKeys.has(`${turn}/${entry.step}`),
    }))
  }
  return Object.freeze(requests)
}

/**
 * 校验 3：每个 `assistant/message.toolCalls` 都有按 callId 配对的 `tool/result`。
 *
 * 只按 callId 配对：结果缺 callId 时无法证明它应答的是哪一次调用，记失败而
 * 不是按顺序猜。
 * @param positions - 位置事实。
 * @returns 校验项。
 */
function checkToolResults(positions: Positions): ReplayCheck {
  const id = 'tool/results'
  const calls = positions.toolCalls
  if (calls.length === 0) return { id, ok: true, detail: 'no tool calls requested' }
  const missing = calls.filter(
    (call) => call.callId === undefined || !positions.toolResultIds.has(call.callId),
  )
  if (missing.length > 0) {
    const described = missing.map((call) =>
      `${call.callId === undefined ? '(no callId)' : `call ${call.callId}`} (${call.name}) in turn ${call.turn} at seq ${call.seq}`)
    return {
      id,
      ok: false,
      detail: `${missing.length} of ${calls.length} tool call(s) have no tool/result: ${listed(described)}`,
    }
  }
  return {
    id,
    ok: true,
    detail: `${calls.length} tool call(s), each matched by a tool/result callId`,
  }
}

/**
 * 校验 4：每个 `turn/start` 都有 `turn/end`。
 *
 * 默认把未闭合轮记失败；`allowOpenTail` 打开时只记 warning（`ok` 仍为 true），
 * 因为崩溃或取消的会话本来就可能在日志末尾留下开着的轮。没有打开的轮可收的
 * `turn/end` 在任何模式下都是失败。
 * @param positions - 位置事实。
 * @param allowOpenTail - 是否放行末尾未闭合的轮。
 * @returns 校验项。
 */
function checkTurnClosure(positions: Positions, allowOpenTail: boolean): ReplayCheck {
  const id = 'turn/closed'
  if (positions.turnStarts.length === 0) {
    if (positions.orphanEndSeqs.length > 0) {
      return {
        id,
        ok: false,
        detail: `${positions.orphanEndSeqs.length} turn/end event(s) with no turn/start at seq ${listed(positions.orphanEndSeqs.map(String))}`,
      }
    }
    return {
      id,
      ok: true,
      detail: 'no turn/start events (legacy session); turn closure is not verifiable',
    }
  }
  const problems: string[] = []
  if (positions.orphanEndSeqs.length > 0) {
    problems.push(
      `${positions.orphanEndSeqs.length} turn/end event(s) with no open turn at seq ${listed(positions.orphanEndSeqs.map(String))}`,
    )
  }
  if (positions.openTurns.length > 0) {
    const described = positions.openTurns.map((mark) => `turn ${mark.turn} (turn/start at seq ${mark.seq})`)
    problems.push(`${positions.openTurns.length} turn(s) never closed: ${listed(described)}`)
  }
  if (positions.openTurns.length > 0 && allowOpenTail && positions.orphanEndSeqs.length === 0) {
    return {
      id,
      ok: true,
      detail: `warning: ${problems.join('; ')} (allowed by allowOpenTail)`,
    }
  }
  if (problems.length > 0) return { id, ok: false, detail: problems.join('; ') }
  return {
    id,
    ok: true,
    detail: `${positions.turnStarts.length} turn(s), all closed by turn/end`,
  }
}

/**
 * 校验 5：事件在 JSON 层可读——是对象、有类型、payload 非空、可序列化。
 *
 * 日志文件按行解析成对象后才会走到这里，所以这一项查的是「读进来的东西能不
 * 能当事件用」；空 payload 与循环引用都会点名到事件下标、seq 与类型。
 * @param events - 事件日志。
 * @returns 校验项。
 */
function checkEventsReadable(events: readonly RecordEvent[]): ReplayCheck {
  const id = 'events/readable'
  const problems: string[] = []
  for (let index = 0; index < events.length; index += 1) {
    const raw = events[index] as unknown
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      problems.push(`event #${index} is not an object`)
      continue
    }
    const record = raw as { seq?: unknown; type?: unknown; data?: unknown }
    const type = typeof record.type === 'string' ? `"${record.type}"` : 'missing'
    const seq = typeof record.seq === 'number' && Number.isFinite(record.seq) ? record.seq : '?'
    const where = `event #${index} (seq ${seq}, type ${type})`
    if (typeof record.type !== 'string' || record.type.length === 0) {
      problems.push(`${where} has no event type`)
    }
    if (record.data === undefined || record.data === null) {
      problems.push(`${where} has an empty payload`)
    } else if (typeof record.data === 'object' && !Array.isArray(record.data)
      && Object.keys(record.data as Record<string, unknown>).length === 0) {
      problems.push(`${where} has an empty payload (no fields)`)
    }
    try {
      if (typeof JSON.stringify(raw) !== 'string') problems.push(`${where} does not serialize to JSON`)
    } catch (error) {
      problems.push(`${where} is not JSON-serializable: ${messageOf(error)}`)
    }
  }
  if (problems.length > 0) {
    return { id, ok: false, detail: `${problems.length} unreadable event(s): ${listed(problems)}` }
  }
  return {
    id,
    ok: true,
    detail: `${events.length} event(s) read as JSON objects with a type and a non-empty data payload`,
  }
}

/**
 * 可选校验：`expect` 断言。
 *
 * 轮数直接比投影结果；工具名比「被 `assistant/message.toolCalls` 请求过的名字」，
 * 只声明在 `request/header.tools` 里但从未被请求的工具不算满足。
 * @param positions - 位置事实。
 * @param turns - 投影出的轮次。
 * @param expect - 调用方给的期望。
 * @returns 校验项。
 */
function checkExpect(
  positions: Positions,
  turns: readonly TurnSummary[],
  expect: ReplayExpectation,
): ReplayCheck {
  const id = 'expect/match'
  const problems: string[] = []
  if (expect.turns !== undefined && expect.turns !== turns.length) {
    problems.push(`expected ${expect.turns} turn(s), found ${turns.length}`)
  }
  const requested = new Set(positions.toolCalls.map((call) => call.name))
  if (expect.tools !== undefined) {
    const missing = expect.tools.filter((name) => !requested.has(name))
    if (missing.length > 0) {
      const present = requested.size === 0 ? 'no tool calls in the log' : `requested: ${listed([...requested])}`
      problems.push(`expected tool(s) never requested: ${listed(missing)} (${present})`)
    }
  }
  if (problems.length > 0) return { id, ok: false, detail: problems.join('; ') }
  return {
    id,
    ok: true,
    detail: `expectation matched: turns=${turns.length}${expect.tools === undefined ? '' : `, tools ${listed(expect.tools)} requested`}`,
  }
}

/**
 * 从一段 record 事件重建每步请求并校验日志。
 *
 * 纯函数：不读文件、不发请求，输入数组不被修改，输出（含嵌套数组与对象）全部
 * 冻结。日志被改动导致 `replayRequests()` 抛错时，报告仍然产出——失败原因进
 * `request/rebuild` 的 detail，而不是异常。
 * @param events - 一段 record 事件，按日志顺序；通常来自 `readSessionEvents()`。
 * @param options - 会话 id、末尾未闭合轮的放行开关与额外断言。
 * @returns 回放报告。
 */
export function buildReplay(events: readonly RecordEvent[], options: ReplayOptions = {}): ReplayReport {
  const positions = scanPositions(events)
  const turns = projectTurns(events)
  let replayed: ReplayedLog
  try {
    replayed = { rebuilt: replayRequests(events) }
  } catch (error) {
    replayed = { error: messageOf(error) }
  }
  const checks: ReplayCheck[] = [
    checkSeqOrder(events),
    checkRequests(positions, replayed),
    checkToolResults(positions),
    checkTurnClosure(positions, options.allowOpenTail === true),
    checkEventsReadable(events),
    ...(options.expect === undefined ? [] : [checkExpect(positions, turns, options.expect)]),
  ]
  const degraded: string[] = []
  if (events.length === 0) {
    degraded.push('the log is empty; nothing to replay')
  } else {
    if (!positions.lifecycle) {
      degraded.push('no turn/start events (legacy session); turn closure is not verifiable')
    }
    if (positions.snapshots.length === 0) {
      degraded.push(
        positions.headers.length === 0
          ? `no request/header events (legacy session); ${positions.steps.length} step(s) recorded but no request can be rebuilt`
          : `${positions.headers.length} request/header event(s) but no request/snapshot events (session predates request snapshots); no request can be rebuilt`,
      )
    }
  }
  const frozenChecks = Object.freeze(checks.map((check) => Object.freeze(check)))
  return Object.freeze({
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    mode: 'verify' as const,
    ok: frozenChecks.every((check) => check.ok),
    turns,
    requests: replayRequestsOf(positions, replayed.rebuilt ?? []),
    checks: frozenChecks,
    errors: Object.freeze(frozenChecks.filter((check) => !check.ok).map((check) => `${check.id}: ${check.detail}`)),
    degraded: Object.freeze(degraded),
  })
}

/**
 * 读取一个已保存会话并做校验回放。
 * @param home - harness home；sessions 目录位于其下。
 * @param sessionId - 会话 id。
 * @returns 回放报告，`sessionId` 已填。
 */
export async function verifySession(home: string, sessionId: string): Promise<ReplayReport> {
  return buildReplay(await readSessionEvents(home, sessionId), { sessionId })
}

/**
 * 把回放报告渲染成 CLI 文本。
 *
 * 结构是「首行摘要 → 每轮及其每步请求 → checks → degraded」。失败项在 checks 块
 * 里以 `FAIL` 标出并带完整 detail，所以 `ok=false` 时能直接读出为什么失败。
 * @param report - {@link buildReplay} 或 {@link verifySession} 的返回值。
 * @returns 多行文本，不含结尾换行。
 */
export function renderReplay(report: ReplayReport): string {
  const lines: string[] = []
  lines.push(
    `replay ${report.sessionId ?? 'session'}  mode=${report.mode}  ok=${report.ok}`
    + `  turns=${report.turns.length}  requests=${report.requests.length}  checks=${report.checks.length}`,
  )
  const byTurn = new Map<number, ReplayRequest[]>()
  for (const request of report.requests) {
    const bucket = byTurn.get(request.turn)
    if (bucket === undefined) byTurn.set(request.turn, [request])
    else bucket.push(request)
  }
  const rendered = new Set<number>()
  for (const turn of report.turns) {
    const facts: string[] = [`turn ${turn.turn}`, `input="${oneLine(turn.input)}"`]
    if (turn.steps !== undefined) facts.push(`steps=${turn.steps}`)
    if (turn.outcome !== undefined) facts.push(`outcome=${turn.outcome}`)
    lines.push(facts.join('  '))
    for (const request of byTurn.get(turn.turn) ?? []) lines.push(renderRequest(request))
    rendered.add(turn.turn)
  }
  // 轮次投影之外还有请求（日志起点在第一条轮起点之前）时不丢证据，单独成块。
  for (const [turn, requests] of byTurn) {
    if (rendered.has(turn)) continue
    lines.push(`turn ${turn}  (no turn summary; events outside the turn projection)`)
    for (const request of requests) lines.push(renderRequest(request))
  }
  lines.push('checks')
  for (const check of report.checks) {
    lines.push(`  ${check.ok ? 'ok  ' : 'FAIL'}  ${check.id.padEnd(16)}${check.detail}`)
  }
  lines.push('degraded')
  if (report.degraded.length === 0) {
    lines.push('  (none)')
  } else {
    for (const note of report.degraded) lines.push(`  - ${note}`)
  }
  return lines.join('\n')
}

/**
 * 渲染一条请求摘要：步号、模型、消息与工具计数。
 * @param request - 重建出的请求摘要。
 * @returns 单行文本。
 */
function renderRequest(request: ReplayRequest): string {
  const tools = request.tools.length === 0 ? '' : ` [${request.tools.join(', ')}]`
  return `  step ${request.step}  model=${request.model ?? '?'}  messages=${request.messageCount}`
    + `  tools=${request.toolCount}${tools}  header=${request.hasHeader ? 'yes' : 'no'}`
}
