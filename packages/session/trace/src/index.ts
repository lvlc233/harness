/**
 * trace 投影：把 record 事件日志变成一棵 span 树（turn → step → model/tool）。
 *
 * 日志只保证事件被追加，不保证生命周期完整：崩溃、取消、限步失败与老会话
 * 都会留下没有闭合事件的东西。所以这里不假设配对齐全——turn/step 按生命周期
 * 事件开合，未闭合的在父 span 关闭处或日志末尾收尾；工具调用取自
 * `assistant/message.toolCalls`（record 没有独立的 tool/call 事件），按 `callId`
 * 与 `tool/result` 配对，结果缺 `callId` 时按出现顺序兜底。没有 `turn/start`
 * 的老会话退化成按 `user/message` 分轮、每条模型回复合成一个 step。
 *
 * 这里只读事件、不碰 record 服务；输入是 `readSessionEvents()` 的返回值或任何
 * 同形状的数组。
 *
 * @module @new-harness/session-trace
 */

import type { RecordEvent, RecordEventMap } from '@new-harness/record'
import { readSessionEvents } from '@new-harness/session-persistence-jsonl'

/** 一个 span 的类别。 */
export type SpanKind = 'turn' | 'step' | 'model' | 'tool'

/**
 * 构成模式里的节点类型：一次思考（`think`）、ReAct 工具循环（`react`）或决策门（`gate`）。
 *
 * 取值直接取自 record 的 `step/start.phase` 契约，避免两处各写一份联合类型。
 */
export type StepPhase = NonNullable<RecordEventMap['step/start']['phase']>

/**
 * span 状态。
 *
 * `running` 表示日志里没有它的结束事件（或它只被父 span 收尾而自身没有结束
 * 事件）；其余三个对应明确的收尾事实。
 */
export type SpanStatus = 'running' | 'ok' | 'error' | 'cancelled'

/** 一轮的结局，与 `turn/end` 的 `outcome` 同词。 */
export type TurnOutcome = 'completed' | 'failed' | 'cancelled'

/** span 的附加事实；值只允许 JSON 标量，便于 `--json` 直接输出。 */
export interface SpanAttributes {
  readonly [key: string]: string | number | boolean
}

/** 树里每个 span 共有的事实。 */
export interface TraceSpan {
  /** 树内稳定标识，例如 `turn-1/step-2/model-1`；同一份日志重复投影结果相同。 */
  readonly id: string
  /** 显示名：turn/step 用类别加序号，model 用 `provider/model`，tool 用工具名。 */
  readonly name: string
  /** 类别。 */
  readonly kind: SpanKind
  /** 打开这个 span 的事件 seq。 */
  readonly startSeq: number
  /** 关闭这个 span 的事件 seq；日志里没有结束事件时省略。 */
  readonly endSeq?: number
  /** 起点时间（epoch 毫秒）；事件缺 `time` 时按相邻事件推算，见 README。 */
  readonly startAt: number
  /** 结束时的时间；未闭合 span 取日志末尾时间。 */
  readonly endAt: number
  /** `endAt - startAt`，时钟回退或两端都缺时间时为 0。 */
  readonly durationMs: number
  /** 状态。 */
  readonly status: SpanStatus
  /** 附加事实；不同类别带不同的键，见 README。 */
  readonly attributes: SpanAttributes
}

/** 一次模型调用。 */
export interface ModelSpan extends TraceSpan {
  /** 类别。 */
  readonly kind: 'model'
}

/** 一次工具调用；成功与失败都由配对的 `tool/result` 决定。 */
export interface ToolSpan extends TraceSpan {
  /** 类别。 */
  readonly kind: 'tool'
  /** 请求它的 `assistant/message.toolCalls[].callId`；日志缺 id 时省略。 */
  readonly callId?: string
}

/** 一个 step：挂这一步的模型调用与它请求的工具。 */
export interface StepTrace extends TraceSpan {
  /** 类别。 */
  readonly kind: 'step'
  /** 1-based 步号；老会话按合成顺序生成。 */
  readonly step: number
  /**
   * 这一步属于构成模式的哪种节点。
   *
   * 来自 `step/start.phase`；老日志、缺 `step/start` 的隐式步与合成步都没有这个事实，
   * 因此省略而不是填一个默认值。
   */
  readonly phase?: StepPhase
  /** 骨架节点 id，来自 `step/start.node`；缺失条件同 {@link StepTrace.phase}。 */
  readonly node?: string
  /** 这一步的模型调用，按发生顺序。 */
  readonly models: readonly ModelSpan[]
  /** 这一步请求的工具调用，按发生顺序。 */
  readonly tools: readonly ToolSpan[]
}

/** 一轮：span 字段加 step 树与计数。 */
export interface TurnTrace extends TraceSpan {
  /** 类别。 */
  readonly kind: 'turn'
  /** 1-based 轮次。 */
  readonly turn: number
  /** `turn/end` 记录的结果；未闭合或老会话时省略。 */
  readonly outcome?: TurnOutcome
  /** 这一轮的 step 树。 */
  readonly steps: readonly StepTrace[]
  /** 这一轮请求的工具调用总数。 */
  readonly toolCount: number
  /** 这一轮发生的模型调用总数（成功与失败都算）。 */
  readonly modelCalls: number
}

/** 投影过程中的可变 span；冻结后才成为 {@link ModelSpan} 等公开形状。 */
interface ModelDraft {
  id: string
  name: string
  startSeq: number
  startAt: number
  endSeq?: number
  endAt: number
  status: SpanStatus
  attributes: Record<string, string | number | boolean>
}

/** 投影过程中的可变工具 span。 */
interface ToolDraft {
  id: string
  name: string
  callId?: string
  startSeq: number
  startAt: number
  endSeq?: number
  endAt: number
  status: SpanStatus
  attributes: Record<string, string | number | boolean>
}

/** 投影过程中的可变 step。 */
interface StepDraft {
  id: string
  step: number
  name: string
  phase?: StepPhase
  node?: string
  startSeq: number
  startAt: number
  endSeq?: number
  endAt: number
  status: SpanStatus
  attributes: Record<string, string | number | boolean>
  models: ModelDraft[]
  tools: ToolDraft[]
}

/** 投影过程中的可变轮次。 */
interface TurnDraft {
  id: string
  turn: number
  name: string
  startSeq: number
  startAt: number
  endSeq?: number
  endAt: number
  status: SpanStatus
  attributes: Record<string, string | number | boolean>
  outcome?: TurnOutcome
  steps: StepDraft[]
}

/**
 * 从 `step/start` 的负载里取构成节点信息。
 *
 * 只认字符串事实：老日志没有这两个字段，缺了就省略，不补默认节点；非字符串的
 * 负载（坏日志）同样当作没有。未知的 `phase` 文本原样保留，它是日志里的证据，
 * 不该在读侧被悄悄丢掉。
 * @param data - `step/start` 的负载。
 * @returns 可写进 step 的 `phase`/`node`。
 */
function stepFactsOf(data: unknown): { readonly phase?: StepPhase; readonly node?: string } {
  if (data === null || typeof data !== 'object') return {}
  const { phase, node } = data as { phase?: unknown; node?: unknown }
  return {
    ...(typeof phase === 'string' && phase !== '' ? { phase: phase as StepPhase } : {}),
    ...(typeof node === 'string' && node !== '' ? { node } : {}),
  }
}

/**
 * 判断一个值是不是有限数字。
 * @param value - 待判断的值。
 * @returns 是有限数字时为 true。
 */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * 把一段文本压成单行并截断，供 span 属性展示。
 * @param text - 原始文本。
 * @param max - 最大字符数。
 * @returns 单行文本。
 */
function oneLine(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/**
 * 事件的 seq；缺失时退回数组下标，保证投影不产生 `NaN`。
 * @param event - 事件。
 * @param index - 数组下标。
 * @returns 序号。
 */
function seqOf(event: RecordEvent, index: number): number {
  return isFiniteNumber((event as { seq?: unknown }).seq) ? event.seq : index
}

/**
 * 按 seq 排序事件。
 *
 * 整份日志都有数字 seq 时才排序；缺 seq 的日志保持原顺序——排序缺键的事件会
 * 把后到的结果排到请求之前，反而破坏配对。
 * @param events - 输入事件。
 * @returns 排序后的副本。
 */
function orderEvents(events: readonly RecordEvent[]): RecordEvent[] {
  const copy = [...events]
  const numeric = copy.every((event) => isFiniteNumber((event as { seq?: unknown }).seq))
  if (numeric) copy.sort((left, right) => (left.seq as number) - (right.seq as number))
  return copy
}

/**
 * 解析每个事件的时间：缺 `time` 时先用前一条的时间，再用后一条的时间。
 *
 * 全缺时间时返回 0，跨度因此为 0；不会因为 `NaN` 让 `durationMs` 变成 NaN。
 * @param events - 已排序事件。
 * @returns 与事件等长的时间数组。
 */
function resolveTimes(events: readonly RecordEvent[]): number[] {
  const times: Array<number | undefined> = events.map((event) => {
    const value = (event as { time?: unknown }).time
    return isFiniteNumber(value) ? value : undefined
  })
  let previous: number | undefined
  for (let index = 0; index < times.length; index += 1) {
    const value = times[index]
    if (value === undefined) {
      if (previous !== undefined) times[index] = previous
    } else {
      previous = value
    }
  }
  let next: number | undefined
  for (let index = times.length - 1; index >= 0; index -= 1) {
    const value = times[index]
    if (value === undefined) {
      if (next !== undefined) times[index] = next
    } else {
      next = value
    }
  }
  return times.map((value) => value ?? 0)
}

/**
 * 计算跨度；时钟回退（`endAt < startAt`）按 0 处理。
 * @param startAt - 起点时间。
 * @param endAt - 终点时间。
 * @returns 非负毫秒数。
 */
function durationOf(startAt: number, endAt: number): number {
  return endAt > startAt ? endAt - startAt : 0
}

/**
 * 冻结属性对象，避免读取方改到投影内部状态。
 * @param attributes - 可写属性。
 * @returns 冻结后的只读属性。
 */
function freezeAttributes(attributes: Record<string, string | number | boolean>): SpanAttributes {
  return Object.freeze({ ...attributes })
}

/**
 * 按公共 span 字段冻结模型调用。
 * @param draft - 可写草稿。
 * @returns 公开的模型 span。
 */
function freezeModel(draft: ModelDraft): ModelSpan {
  return Object.freeze({
    kind: 'model',
    id: draft.id,
    name: draft.name,
    startSeq: draft.startSeq,
    ...(draft.endSeq === undefined ? {} : { endSeq: draft.endSeq }),
    startAt: draft.startAt,
    endAt: draft.endAt,
    durationMs: durationOf(draft.startAt, draft.endAt),
    status: draft.status,
    attributes: freezeAttributes(draft.attributes),
  })
}

/**
 * 按公共 span 字段冻结工具调用。
 * @param draft - 可写草稿。
 * @returns 公开的工具 span。
 */
function freezeTool(draft: ToolDraft): ToolSpan {
  return Object.freeze({
    kind: 'tool',
    id: draft.id,
    name: draft.name,
    ...(draft.callId === undefined ? {} : { callId: draft.callId }),
    startSeq: draft.startSeq,
    ...(draft.endSeq === undefined ? {} : { endSeq: draft.endSeq }),
    startAt: draft.startAt,
    endAt: draft.endAt,
    durationMs: durationOf(draft.startAt, draft.endAt),
    status: draft.status,
    attributes: freezeAttributes(draft.attributes),
  })
}

/**
 * 冻结 step 及其模型与工具子 span。
 *
 * step 的 `endAt` 会扩到子 span 的最大终点：老会话里工具结果晚于合成的
 * step 结束时间，父 span 的时长不该短于自己的子 span。
 * @param draft - 可写草稿。
 * @returns 公开的 step。
 */
function freezeStep(draft: StepDraft): StepTrace {
  const models = Object.freeze(draft.models.map(freezeModel))
  const tools = Object.freeze(draft.tools.map(freezeTool))
  const endAt = Math.max(
    draft.endAt,
    ...models.map((model) => model.endAt),
    ...tools.map((tool) => tool.endAt),
  )
  return Object.freeze({
    kind: 'step',
    id: draft.id,
    name: draft.name,
    step: draft.step,
    ...(draft.phase === undefined ? {} : { phase: draft.phase }),
    ...(draft.node === undefined ? {} : { node: draft.node }),
    startSeq: draft.startSeq,
    ...(draft.endSeq === undefined ? {} : { endSeq: draft.endSeq }),
    startAt: draft.startAt,
    endAt,
    durationMs: durationOf(draft.startAt, endAt),
    status: draft.status,
    attributes: freezeAttributes(draft.attributes),
    models,
    tools,
  })
}

/**
 * 冻结一轮及其 step 树。
 *
 * 与 step 同理，`endAt` 取自身与子 span 的最大终点；计数从子 span 现算，
 * 不信任事件里的声明值。
 * @param draft - 可写草稿。
 * @returns 公开的轮次。
 */
function freezeTurn(draft: TurnDraft): TurnTrace {
  const steps = Object.freeze(draft.steps.map(freezeStep))
  const endAt = Math.max(draft.endAt, ...steps.map((step) => step.endAt))
  let toolCount = 0
  let modelCalls = 0
  for (const step of steps) {
    toolCount += step.tools.length
    modelCalls += step.models.length
  }
  return Object.freeze({
    kind: 'turn',
    id: draft.id,
    name: draft.name,
    turn: draft.turn,
    startSeq: draft.startSeq,
    ...(draft.endSeq === undefined ? {} : { endSeq: draft.endSeq }),
    startAt: draft.startAt,
    endAt,
    durationMs: durationOf(draft.startAt, endAt),
    status: draft.status,
    attributes: freezeAttributes(draft.attributes),
    ...(draft.outcome === undefined ? {} : { outcome: draft.outcome }),
    steps,
    toolCount,
    modelCalls,
  })
}

/**
 * 按 `turn/end.outcome` 映射 span 状态。
 * @param outcome - 轮次结局。
 * @returns 对应的状态。
 */
function statusOfOutcome(outcome: TurnOutcome): SpanStatus {
  return outcome === 'completed' ? 'ok' : outcome === 'failed' ? 'error' : 'cancelled'
}

/**
 * 在一轮里找还没收到结果的工具 span，按 callId 匹配；没有 callId 时取最早的。
 *
 * 以 `endSeq === undefined` 作为“没有结果”的标记，所以被父 span 提前收尾的
 * 调用仍能在结果晚到时补上真正的结束事件。
 * @param turn - 当前轮；没有轮时为 undefined。
 * @param callId - 结果事件带的调用 id，可缺省。
 * @returns 命中的工具草稿；没有可配对项时为 undefined。
 */
function findOpenTool(turn: TurnDraft | undefined, callId: string | undefined): ToolDraft | undefined {
  if (turn === undefined) return undefined
  const open = turn.steps.flatMap((step) => step.tools).filter((tool) => tool.endSeq === undefined)
  if (callId !== undefined) return open.find((tool) => tool.callId === callId)
  return open[0]
}

/**
 * 用生命周期事件投影。
 *
 * 规则：`turn/start` 开轮、`turn/end` 收轮；`step/start` 开步并记下它声明的
 * `phase`/`node`（构成模式的节点类型与 id），`step/end` 收步；`request/header`
 * 开一次模型 span，`assistant/message` 或
 * `assistant/attempt` 收它；工具 span 从带 `toolCalls` 的 assistant 消息开始，
 * 由配对的 `tool/result` 结束。重复的开轮/开步先给旧 span 收尾；到日志末尾仍
 * 开着的 span 以最后一条事件的时间收尾并标 `running`，`endSeq` 留空。
 * @param events - 已按 seq 排序的事件。
 * @param times - 与事件等长的时间。
 * @returns 轮次树。
 */
function projectLifecycle(events: readonly RecordEvent[], times: readonly number[]): readonly TurnTrace[] {
  const turns: TurnDraft[] = []
  let turn: TurnDraft | undefined
  let step: StepDraft | undefined
  let model: ModelDraft | undefined
  /** 全局递增，给没有 callId 的工具 span 造唯一 id。 */
  let toolSequence = 0

  /**
   * 取某个下标的事件 seq。
   * @param index - 数组下标。
   * @returns 序号。
   */
  const seqAt = (index: number): number => seqOf(events[index]!, index)

  /**
   * 取某个下标的事件时间。
   * @param index - 数组下标。
   * @returns 时间。
   */
  const timeAt = (index: number): number => times[index] ?? 0

  /**
   * 某个事件之前一条事件的收尾位置；没有前一条时退回事件自身。
   * @param index - 数组下标。
   * @returns 收尾用的 seq 与时间。
   */
  const boundary = (index: number): { seq: number; at: number } => index > 0
    ? { seq: seqAt(index - 1), at: timeAt(index - 1) }
    : { seq: seqAt(index), at: timeAt(index) }

  /**
   * 开一个 step 草稿。
   * @param owner - 所属轮次。
   * @param rawIndex - 事件声明的 1-based 步号；无效时按顺序生成。
   * @param seq - 起点 seq。
   * @param at - 起点时间。
   * @param facts - 构成节点信息；隐式步没有这些事实。
   * @param attributes - 额外属性。
   * @returns 新草稿。
   */
  const openStep = (
    owner: TurnDraft,
    rawIndex: unknown,
    seq: number,
    at: number,
    facts: { readonly phase?: StepPhase; readonly node?: string } = {},
    attributes: Record<string, string | number | boolean> = {},
  ): StepDraft => {
    const draft: StepDraft = {
      id: `${owner.id}/step-${owner.steps.length + 1}`,
      step: isFiniteNumber(rawIndex) ? rawIndex : owner.steps.length + 1,
      name: `step ${isFiniteNumber(rawIndex) ? rawIndex : owner.steps.length + 1}`,
      ...(facts.phase === undefined ? {} : { phase: facts.phase }),
      ...(facts.node === undefined ? {} : { node: facts.node }),
      startSeq: seq,
      startAt: at,
      endAt: at,
      status: 'running',
      attributes: { step: isFiniteNumber(rawIndex) ? rawIndex : owner.steps.length + 1, ...attributes },
      models: [],
      tools: [],
    }
    owner.steps.push(draft)
    return draft
  }

  /**
   * 开一次模型 span；`startSeq` 取 header 事件，缺 header 时由调用方传步起点。
   * @param owner - 所属 step。
   * @param seq - 起点 seq。
   * @param at - 起点时间。
   * @param name - 显示名。
   * @param attributes - 模型路由等属性。
   * @returns 新草稿。
   */
  const openModel = (
    owner: StepDraft,
    seq: number,
    at: number,
    name: string,
    attributes: Record<string, string | number | boolean>,
  ): ModelDraft => {
    const draft: ModelDraft = {
      id: `${owner.id}/model-${owner.models.length + 1}`,
      name,
      startSeq: seq,
      startAt: at,
      endAt: at,
      status: 'running',
      attributes: { step: owner.step, ...attributes },
    }
    owner.models.push(draft)
    model = draft
    return draft
  }

  /**
   * 关闭当前模型 span。
   * @param seq - 结束事件 seq；父 span 收尾时传 undefined，保持“没有结束事件”。
   * @param at - 结束时间。
   * @param status - 结束状态。
   * @param extra - 追加到属性上的事实。
   */
  const closeModel = (
    seq: number | undefined,
    at: number,
    status: SpanStatus,
    extra: Record<string, string | number | boolean> = {},
  ): void => {
    if (model === undefined) return
    if (seq !== undefined) model.endSeq = seq
    model.endAt = at
    model.status = status
    Object.assign(model.attributes, extra)
    model = undefined
  }

  /**
   * 关闭当前 step：没有结束事件的模型与工具 span 跟着收尾。
   * @param seq - 结束事件 seq；父 span 收尾时为 undefined。
   * @param at - 结束时间。
   * @param status - step 自身状态。
   * @param childStatus - 没有结束事件的子 span 的状态。
   */
  const closeStep = (
    seq: number | undefined,
    at: number,
    status: SpanStatus,
    childStatus: SpanStatus,
  ): void => {
    if (step === undefined) return
    closeModel(seq, at, childStatus)
    for (const tool of step.tools) {
      if (tool.endSeq !== undefined) continue
      if (seq !== undefined) tool.endSeq = seq
      tool.endAt = at
      tool.status = childStatus
    }
    if (seq !== undefined) step.endSeq = seq
    step.endAt = at
    step.status = status
    step = undefined
  }

  /**
   * 关闭当前轮：step 树跟着收尾，状态向子 span 继承。
   * @param seq - 结束事件 seq；出现在收尾边界或日志末尾时为 undefined。
   * @param at - 结束时间。
   * @param status - 轮次状态。
   * @param outcome - `turn/end` 声明的结果。
   */
  const closeTurn = (seq: number | undefined, at: number, status: SpanStatus, outcome?: TurnOutcome): void => {
    if (turn === undefined) return
    closeStep(seq, at, status, status)
    if (seq !== undefined) turn.endSeq = seq
    turn.endAt = at
    turn.status = status
    if (outcome !== undefined) turn.outcome = outcome
    turn = undefined
  }

  /**
   * 拿到当前 step；事件落在轮内但缺 `step/start` 时补一个隐式 step。
   * @param seq - 事件 seq。
   * @param at - 事件时间。
   * @returns 当前 step；不在轮内时为 undefined。
   */
  const ensureStep = (seq: number, at: number): StepDraft | undefined => {
    if (turn === undefined) return undefined
    if (step === undefined) step = openStep(turn, turn.steps.length + 1, seq, at, {}, { implicit: true })
    return step
  }

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!
    const seq = seqAt(index)
    const at = timeAt(index)

    if (event.type === 'turn/start') {
      // 上一轮没有 turn/end：在它最后一条事件处收尾，标 running。
      if (turn !== undefined) closeTurn(undefined, boundary(index).at, 'running')
      step = undefined
      model = undefined
      const turnNumber = turns.length + 1
      const data = event.data as { input?: unknown; source?: unknown }
      turn = {
        id: `turn-${turnNumber}`,
        turn: turnNumber,
        name: `turn ${turnNumber}`,
        startSeq: seq,
        startAt: at,
        endAt: at,
        status: 'running',
        attributes: {
          ...(typeof data.input === 'string' ? { input: oneLine(data.input) } : {}),
          ...(typeof data.source === 'string' ? { source: data.source } : {}),
        },
        steps: [],
      }
      turns.push(turn)
      continue
    }
    // 轮外的事件不参与树的形状（例如日志开头没有 turn/start 的残留）。
    if (turn === undefined) continue

    if (event.type === 'step/start') {
      // 上一步没有 step/end：在它的最后一条事件处收尾。
      if (step !== undefined) closeStep(undefined, boundary(index).at, 'running', 'running')
      step = openStep(
        turn,
        (event.data as { index?: unknown }).index,
        seq,
        at,
        stepFactsOf(event.data),
      )
      continue
    }

    if (event.type === 'request/header') {
      const owner = ensureStep(seq, at)
      if (owner === undefined) continue
      const data = event.data as {
        step?: unknown
        provider?: unknown
        model?: unknown
        tools?: readonly unknown[]
      }
      const provider = typeof data.provider === 'string' ? data.provider : undefined
      const modelName = typeof data.model === 'string' ? data.model : undefined
      const name = provider !== undefined && modelName !== undefined ? `${provider}/${modelName}` : 'model'
      const attributes: Record<string, string | number | boolean> = {
        ...(provider === undefined ? {} : { provider }),
        ...(modelName === undefined ? {} : { model: modelName }),
        ...(Array.isArray(data.tools) ? { toolCount: data.tools.length } : {}),
      }
      // 同一 step 的重复 header（重放/恢复）不再新开 span，只补事实。
      if (model === undefined) openModel(owner, seq, at, name, attributes)
      else Object.assign(model.attributes, attributes)
      continue
    }

    if (event.type === 'assistant/message') {
      const owner = ensureStep(seq, at)
      if (owner === undefined) continue
      const data = event.data as {
        content?: unknown
        toolCalls?: readonly { callId?: unknown; name?: unknown; arguments?: unknown }[]
        usage?: { inputTokens?: unknown; outputTokens?: unknown }
      }
      if (model === undefined) openModel(owner, owner.startSeq, owner.startAt, 'model', {})
      closeModel(seq, at, 'ok', {
        ...(typeof data.content === 'string' ? { contentLength: data.content.length } : {}),
        ...(isFiniteNumber(data.usage?.inputTokens) ? { inputTokens: data.usage.inputTokens } : {}),
        ...(isFiniteNumber(data.usage?.outputTokens) ? { outputTokens: data.usage.outputTokens } : {}),
      })
      for (const call of Array.isArray(data.toolCalls) ? data.toolCalls : []) {
        toolSequence += 1
        const callId = typeof call.callId === 'string' ? call.callId : undefined
        owner.tools.push({
          id: `${owner.id}/tool-${callId ?? toolSequence}`,
          name: typeof call.name === 'string' ? call.name : 'tool',
          ...(callId === undefined ? {} : { callId }),
          startSeq: seq,
          startAt: at,
          endAt: at,
          status: 'running',
          attributes: {
            ...(callId === undefined ? {} : { callId }),
            ...(typeof call.arguments === 'string' ? { arguments: call.arguments } : {}),
          },
        })
      }
      continue
    }

    if (event.type === 'assistant/attempt') {
      const owner = ensureStep(seq, at)
      if (owner === undefined) continue
      const data = event.data as { outcome?: unknown; error?: unknown }
      if (model === undefined) openModel(owner, owner.startSeq, owner.startAt, 'model', {})
      closeModel(seq, at, data.outcome === 'cancelled' ? 'cancelled' : 'error', {
        ...(typeof data.error === 'string' ? { error: data.error } : {}),
      })
      continue
    }

    if (event.type === 'tool/result') {
      const data = event.data as { callId?: unknown; content?: unknown; isError?: unknown }
      const callId = typeof data.callId === 'string' ? data.callId : undefined
      const target = findOpenTool(turn, callId)
      const status: SpanStatus = data.isError === true ? 'error' : 'ok'
      if (target !== undefined) {
        target.endSeq = seq
        target.endAt = at
        target.status = status
        Object.assign(target.attributes, {
          ...(data.isError === true ? { isError: true } : {}),
          ...(typeof data.content === 'string' ? { contentLength: data.content.length } : {}),
        })
        continue
      }
      // 没有对应请求的结果：单独成一个 span，不丢日志里的证据。
      const owner = ensureStep(seq, at)
      if (owner === undefined) continue
      toolSequence += 1
      owner.tools.push({
        id: `${owner.id}/tool-result-${toolSequence}`,
        name: 'tool',
        ...(callId === undefined ? {} : { callId }),
        startSeq: seq,
        startAt: at,
        endSeq: seq,
        endAt: at,
        status,
        attributes: {
          ...(callId === undefined ? {} : { callId }),
          ...(data.isError === true ? { isError: true } : {}),
          ...(typeof data.content === 'string' ? { contentLength: data.content.length } : {}),
        },
      })
      continue
    }

    if (event.type === 'step/end') {
      if (step === undefined) continue
      // step/end 是这一步的明确收尾；没等到结果的调用仍算没有结束事件。
      closeStep(seq, at, 'ok', 'running')
      continue
    }

    if (event.type === 'turn/end') {
      const data = event.data as { outcome?: unknown }
      const outcome: TurnOutcome = data.outcome === 'failed'
        ? 'failed'
        : data.outcome === 'cancelled' ? 'cancelled' : 'completed'
      closeTurn(seq, at, statusOfOutcome(outcome), outcome)
    }
  }

  // 日志末尾仍未闭合的 turn/span：收尾到最后一个事件，标 running。
  if (turn !== undefined) closeTurn(undefined, timeAt(events.length - 1), 'running')

  return Object.freeze(turns.map(freezeTurn))
}

/**
 * 老会话没有生命周期事件：按 `user/message` 分轮，每条 assistant 回复合成一步。
 *
 * 合成 step 的起点取它之前最后一条事件（回复自身的到达时间当终点）；工具
 * 调用从带 `toolCalls` 的回复开始、到结果结束。轮次没有 `turn/end`，所以
 * `endSeq` 留空，状态按日志形状推断：最后一条 assistant 没有请求工具即视为
 * 正常结束，否则视为没有收尾。
 * @param events - 已排序事件。
 * @param times - 与事件等长的时间。
 * @returns 轮次树。
 */
function projectLegacy(events: readonly RecordEvent[], times: readonly number[]): readonly TurnTrace[] {
  const turns: TurnDraft[] = []
  let turn: TurnDraft | undefined
  /** 最后一条 assistant 是否还在等工具结果。 */
  let pendingCalls = false
  /** 本轮是否见过 assistant 回复。 */
  let replies = 0
  /** 本轮最后一次失败/取消的尝试。 */
  let failure: SpanStatus | undefined
  let toolSequence = 0

  /**
   * 取某个下标的事件时间。
   * @param index - 数组下标。
   * @returns 时间。
   */
  const timeAt = (index: number): number => times[index] ?? 0

  /**
   * 取某个下标的事件 seq。
   * @param index - 数组下标。
   * @returns 序号。
   */
  const seqAt = (index: number): number => seqOf(events[index]!, index)

  /**
   * 收尾当前轮：未拿到结果的工具 span 与末尾 step 一起标 running。
   *
   * 老会话没有 `turn/end`，所以这里不写 `endSeq`；轮次状态按日志形状推断。
   * @param at - 收尾时间。
   */
  const closeLegacyTurn = (at: number): void => {
    if (turn === undefined) return
    let openTools = false
    for (const step of turn.steps) {
      for (const tool of step.tools) {
        if (tool.endSeq !== undefined) continue
        openTools = true
        tool.endAt = at
        tool.status = 'running'
      }
    }
    const lastStep = turn.steps.at(-1)
    if (lastStep !== undefined) {
      lastStep.endAt = Math.max(lastStep.endAt, at)
      if (lastStep.tools.some((tool) => tool.endSeq === undefined)) lastStep.status = 'running'
    }
    turn.endAt = at
    if (failure !== undefined) turn.status = failure
    else turn.status = replies > 0 && !pendingCalls && !openTools ? 'ok' : 'running'
    turn = undefined
    pendingCalls = false
    replies = 0
    failure = undefined
  }

  /**
   * 在当前轮里新加一个合成 step；老会话的每条 assistant 回复各占一步。
   * @param owner - 所属轮次。
   * @param seq - 起点 seq。
   * @param at - 起点时间。
   * @returns 新草稿。
   */
  const addLegacyStep = (owner: TurnDraft, seq: number, at: number): StepDraft => {
    const index = owner.steps.length + 1
    const draft: StepDraft = {
      id: `${owner.id}/step-${index}`,
      step: index,
      name: `step ${index}`,
      startSeq: seq,
      startAt: at,
      endAt: at,
      status: 'running',
      attributes: { step: index, synthetic: true },
      models: [],
      tools: [],
    }
    owner.steps.push(draft)
    return draft
  }

  /**
   * 拿到当前轮里可挂工具 span 的 step；没有就补一个合成 step。
   * @param owner - 所属轮次。
   * @param seq - 起点 seq。
   * @param at - 起点时间。
   * @returns step。
   */
  const ensureLegacyStep = (owner: TurnDraft, seq: number, at: number): StepDraft =>
    owner.steps.at(-1) ?? addLegacyStep(owner, seq, at)

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!
    const seq = seqAt(index)
    const at = timeAt(index)

    if (event.type === 'user/message') {
      if (turn !== undefined) closeLegacyTurn(index > 0 ? timeAt(index - 1) : at)
      const turnNumber = turns.length + 1
      const data = event.data as { content?: unknown }
      turn = {
        id: `turn-${turnNumber}`,
        turn: turnNumber,
        name: `turn ${turnNumber}`,
        startSeq: seq,
        startAt: at,
        endAt: at,
        status: 'running',
        attributes: {
          ...(typeof data.content === 'string' ? { input: oneLine(data.content) } : {}),
        },
        steps: [],
      }
      turns.push(turn)
      pendingCalls = false
      replies = 0
      failure = undefined
      continue
    }
    // 第一条用户消息之前的事件没有归属，丢掉。
    if (turn === undefined) continue

    if (event.type === 'assistant/message') {
      const data = event.data as {
        content?: unknown
        toolCalls?: readonly { callId?: unknown; name?: unknown; arguments?: unknown }[]
        usage?: { inputTokens?: unknown; outputTokens?: unknown }
      }
      const startSeq = index > 0 ? seqAt(index - 1) : seq
      const startAt = index > 0 ? timeAt(index - 1) : at
      const owner = addLegacyStep(turn, startSeq, startAt)
      // 老会话没有 step/start：回复本身就当作这一步的结束。
      owner.endSeq = seq
      owner.endAt = at
      owner.status = 'ok'
      const modelDraft: ModelDraft = {
        id: `${owner.id}/model-1`,
        name: 'model',
        startSeq: owner.startSeq,
        startAt: owner.startAt,
        endSeq: seq,
        endAt: at,
        status: 'ok',
        attributes: {
          step: owner.step,
          ...(typeof data.content === 'string' ? { contentLength: data.content.length } : {}),
          ...(isFiniteNumber(data.usage?.inputTokens) ? { inputTokens: data.usage.inputTokens } : {}),
          ...(isFiniteNumber(data.usage?.outputTokens) ? { outputTokens: data.usage.outputTokens } : {}),
        },
      }
      owner.models.push(modelDraft)
      const calls = Array.isArray(data.toolCalls) ? data.toolCalls : []
      for (const call of calls) {
        toolSequence += 1
        const callId = typeof call.callId === 'string' ? call.callId : undefined
        owner.tools.push({
          id: `${owner.id}/tool-${callId ?? toolSequence}`,
          name: typeof call.name === 'string' ? call.name : 'tool',
          ...(callId === undefined ? {} : { callId }),
          startSeq: seq,
          startAt: at,
          endAt: at,
          status: 'running',
          attributes: {
            ...(callId === undefined ? {} : { callId }),
            ...(typeof call.arguments === 'string' ? { arguments: call.arguments } : {}),
          },
        })
      }
      replies += 1
      pendingCalls = calls.length > 0
      failure = undefined
      continue
    }

    if (event.type === 'assistant/attempt') {
      const data = event.data as { outcome?: unknown; error?: unknown }
      const startSeq = index > 0 ? seqAt(index - 1) : seq
      const startAt = index > 0 ? timeAt(index - 1) : at
      const status: SpanStatus = data.outcome === 'cancelled' ? 'cancelled' : 'error'
      const owner = addLegacyStep(turn, startSeq, startAt)
      owner.endSeq = seq
      owner.endAt = at
      owner.status = status
      owner.models.push({
        id: `${owner.id}/model-1`,
        name: 'model',
        startSeq,
        startAt,
        endSeq: seq,
        endAt: at,
        status,
        attributes: {
          step: owner.step,
          ...(typeof data.error === 'string' ? { error: data.error } : {}),
        },
      })
      failure = status
      pendingCalls = false
      continue
    }

    if (event.type === 'tool/result') {
      const data = event.data as { callId?: unknown; content?: unknown; isError?: unknown }
      const callId = typeof data.callId === 'string' ? data.callId : undefined
      const target = findOpenTool(turn, callId)
      const status: SpanStatus = data.isError === true ? 'error' : 'ok'
      if (target !== undefined) {
        target.endSeq = seq
        target.endAt = at
        target.status = status
        Object.assign(target.attributes, {
          ...(data.isError === true ? { isError: true } : {}),
          ...(typeof data.content === 'string' ? { contentLength: data.content.length } : {}),
        })
        continue
      }
      const owner = ensureLegacyStep(turn, seq, at)
      if (owner === undefined) continue
      toolSequence += 1
      owner.tools.push({
        id: `${owner.id}/tool-result-${toolSequence}`,
        name: 'tool',
        ...(callId === undefined ? {} : { callId }),
        startSeq: seq,
        startAt: at,
        endSeq: seq,
        endAt: at,
        status,
        attributes: {
          ...(callId === undefined ? {} : { callId }),
          ...(data.isError === true ? { isError: true } : {}),
          ...(typeof data.content === 'string' ? { contentLength: data.content.length } : {}),
        },
      })
    }
  }

  if (turn !== undefined) closeLegacyTurn(timeAt(events.length - 1))

  return Object.freeze(turns.map(freezeTurn))
}

/**
 * 从 record 事件投影 span 树。
 *
 * 纯函数：输入数组不被修改，输出全部冻结；同一份日志重复调用得到相等结果。
 * 有 `turn/start` 时走生命周期投影，否则走老会话退化投影。
 * @param events - record 事件；允许乱序，seq 完整时先按 seq 排序。
 * @returns 轮次树，按事件顺序。
 */
export function buildTrace(events: readonly RecordEvent[]): readonly TurnTrace[] {
  const ordered = orderEvents(events)
  if (ordered.length === 0) return Object.freeze([])
  const times = resolveTimes(ordered)
  const hasLifecycle = ordered.some((event) => event.type === 'turn/start')
  return hasLifecycle ? projectLifecycle(ordered, times) : projectLegacy(ordered, times)
}

/**
 * 读取一个已保存会话并投影 span 树。
 * @param home - harness home；sessions 目录位于其下。
 * @param sessionId - 会话 id。
 * @returns 轮次树。
 */
export async function readTrace(home: string, sessionId: string): Promise<readonly TurnTrace[]> {
  return buildTrace(await readSessionEvents(home, sessionId))
}

/**
 * 把毫秒数格式化成 CLI 里好读的时长。
 * @param durationMs - 毫秒数。
 * @returns `123ms` 或 `1.2s` 形状的文本。
 */
function formatDuration(durationMs: number): string {
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`
  return `${(durationMs / 1000).toFixed(1)}s`
}

/**
 * 把轮次树渲染成缩进文本树，供 CLI 直接打印。
 *
 * 每行是 `名字  状态  时长  事实`；step 行在日志带 `step/start.phase`/`node` 时
 * 追加 `node=` 与 `phase=`（老日志没有就不写），模型 span 带 token 用量，工具
 * span 带 `callId`，turn 行带 `steps/tools/models` 计数。空数组返回空串。
 * @param turns - {@link buildTrace} 的返回值。
 * @returns 多行文本，不含结尾换行。
 */
export function renderTrace(turns: readonly TurnTrace[]): string {
  const lines: string[] = []
  for (const turn of turns) {
    lines.push(
      `${turn.name}  ${turn.status}  ${formatDuration(turn.durationMs)}`
      + `  steps=${turn.steps.length} tools=${turn.toolCount} models=${turn.modelCalls}`,
    )
    for (const step of turn.steps) {
      const node = step.node === undefined ? '' : `  node=${step.node}`
      const phase = step.phase === undefined ? '' : `  phase=${step.phase}`
      lines.push(
        `  ${step.name}  ${step.status}  ${formatDuration(step.durationMs)}  tools=${step.tools.length}${node}${phase}`,
      )
      for (const model of step.models) {
        const tokens = model.attributes.inputTokens !== undefined && model.attributes.outputTokens !== undefined
          ? `  tokens=${String(model.attributes.inputTokens)}/${String(model.attributes.outputTokens)}`
          : ''
        lines.push(`    ${model.name}  ${model.status}  ${formatDuration(model.durationMs)}${tokens}`)
      }
      for (const tool of step.tools) {
        const callId = tool.callId === undefined ? '' : `  callId=${tool.callId}`
        lines.push(`    ${tool.name}  ${tool.status}  ${formatDuration(tool.durationMs)}${callId}`)
      }
    }
  }
  return lines.join('\n')
}
