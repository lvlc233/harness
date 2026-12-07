/**
 * 上下文压力估算：把一次请求（或一整个会话日志）的输入拆成文本、文件、工具与
 * 图片四类 token，并给出它相对上下文窗口的位置。
 *
 * 所有估算都是本地启发式：没有分词器，不读网络，也不内置任何厂商的 token 数字。
 * 算不出来的部分标 unknown，绝不编一个数——图片只有在调用方给出每张的估算时才
 * 计入总量，否则只记张数。
 *
 * 本包只有纯函数：不注册 `ctx`，不写事件，不读写文件。
 *
 * @module @new-harness/llm-token-meter
 */

import { filePlaceholderText } from '@new-harness/llm'
import type {
  LlmContent,
  ResolvedChatRequest,
  ResolvedContentBlock,
  ToolCall,
  ToolSchema,
} from '@new-harness/llm'
import type { RecordEvent } from '@new-harness/record'

/** ASCII（码位 < 128）文本的字符/token 比：每 4 个字符算 1 token，向上取整。 */
export const TEXT_CHARS_PER_TOKEN = 4

/** 一段内容的估算结果：token 总量加块张数。 */
export interface ContentEstimate {
  /** 文本 token 与文件占位文本 token 之和。 */
  readonly tokens: number
  /** 图片块张数；它们的 token 不计入 {@link ContentEstimate.tokens}。 */
  readonly images: number
  /** 文件块张数；它们的占位文本 token 已经算进 {@link ContentEstimate.tokens}。 */
  readonly files: number
  /** 没有计入 token 的图片张数；内容级估算没有图片口径，因此等于 `images`。 */
  readonly unknownImages: number
}

/**
 * 一次请求的估算：四类 token 分项加总量。
 *
 * `total` 只含已计数的部分；{@link TokenEstimate.unknownImages} 大于 0 时它偏低。
 */
export interface TokenEstimate {
  /** 纯文本 token。 */
  readonly text: number
  /** 文件块占位文本的 token。 */
  readonly files: number
  /** 工具声明序列化后的 token。 */
  readonly tools: number
  /** 图片 token：调用方给出的全部图片估算总量；没给图片口径时是 0。 */
  readonly images: number
  /** 四项之和。 */
  readonly total: number
  /** 没有计入 `total` 的图片张数。 */
  readonly unknownImages: number
}

/** `estimateRequestTokens()` 的选项。 */
export interface RequestEstimateOptions {
  /**
   * 本次请求全部图片的估算 token 总量。
   *
   * 不是每张图的平均值：给出时直接记进 `images`，不再乘图片张数，并让
   * `unknownImages` 为 0；省略、负数或非有限数时图片全部记为 unknown，不参与
   * `total`。
   */
  readonly imageTokens?: number
}

/**
 * 日志里记录的一份估计。
 *
 * 总量一定有；分项只有在写入方记了完整 `estimate` 时才有。只有总量时不把分项
 * 按 0 拆开——那会把「不知道」写成「没有」。
 */
export interface RecordedEstimate {
  /** 输入 token 估算总量。 */
  readonly total: number
  /** 四类分项；日志只记了总量时为 `undefined`。 */
  readonly breakdown?: TokenEstimate
}

/** 一份估计相对上下文窗口的位置。 */
export interface ContextPressure {
  /** 被度量的这份估计。 */
  readonly estimate: RecordedEstimate
  /** 分母：上下文窗口；没有可信窗口时整项省略。 */
  readonly contextWindow?: number
  /** `estimate.total / contextWindow`；没有窗口时省略，不编分母。 */
  readonly ratio?: number
  /** `contextWindow - estimate.total`；为负表示已经超出窗口。没有窗口时省略。 */
  readonly remaining?: number
  /** `estimate.total` 是否漏掉了未估算的图片。 */
  readonly partial: boolean
}

/** 一步的压力：步序号加这一步的估计。 */
export interface SessionPressureStep {
  /** 这一步在当轮里的序号，取自 `request/header.step`。 */
  readonly step: number
  /** 这一步的上下文压力。 */
  readonly pressure: ContextPressure
}

/** 回放一段日志得到的压力序列。 */
export interface SessionPressure {
  /** 每一步的压力，按 `request/header` 的事件顺序；没有可读估计时为空数组。 */
  readonly steps: readonly SessionPressureStep[]
  /** 最后一步的压力；没有可读估计时省略。 */
  readonly latest?: ContextPressure
  /** `estimate.total` 最大的一步，并列时取靠前的一步；没有可读估计时省略。 */
  readonly peak?: ContextPressure
}

/** 可估算的内容：公共请求正文，或请求组装层解析后的正文。 */
type EstimableContent = LlmContent | readonly ResolvedContentBlock[]

/** 一段内容按类别拆开的原始计数，供 {@link estimateContentTokens} 与请求累加共用。 */
interface ContentParts {
  /** 文本 token。 */
  readonly textTokens: number
  /** 文件占位文本 token。 */
  readonly fileTokens: number
  /** 文件块张数。 */
  readonly fileCount: number
  /** 图片块张数。 */
  readonly imageCount: number
}

/**
 * 把一个值收敛成非负有限数。
 * @param value - 任意来源的原始值。
 * @returns 有限且 ≥ 0 时为该数，否则为 `undefined`（表示没有）。
 */
function countOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * 校验一个上下文窗口。
 * @param value - 任意来源的原始值。
 * @returns 有限正数时为该数，否则为 `undefined`（不拿 0 或负数当分母）。
 */
function windowOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * 校验一个普通对象（非 null、非数组）。
 * @param value - 任意来源的原始值。
 * @returns 是普通对象时为 true。
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 估算一段文本的 token 数。
 *
 * ASCII（码位 < 128）按每 {@link TEXT_CHARS_PER_TOKEN} 个字符 1 token 向上取整，
 * 非 ASCII 每个字符 1 token；两者相加。空串是 0。这是字符级启发式，不分词，
 * 因此不是任何厂商的精确计数。
 * @param text - 待估算的文本。
 * @returns 估算出的 token 数。
 */
export function estimateTextTokens(text: string): number {
  let ascii = 0
  let other = 0
  for (const char of text) {
    if ((char.codePointAt(0) ?? 0) < 128) ascii += 1
    else other += 1
  }
  return Math.ceil(ascii / TEXT_CHARS_PER_TOKEN) + other
}

/**
 * 把一段内容按文本、文件占位与图片张数拆开。
 *
 * 字符串整体算文本；内容块里 `text` 算文本、`file` 换成
 * `filePlaceholderText()` 的占位文本、`image` 只记张数——图片字节不进请求，
 * 这里也没有图片口径，不猜 token。
 * @param content - 一段消息正文。
 * @returns 按类别拆开的计数。
 */
function contentParts(content: EstimableContent): ContentParts {
  if (typeof content === 'string') {
    return { textTokens: estimateTextTokens(content), fileTokens: 0, fileCount: 0, imageCount: 0 }
  }
  let textTokens = 0
  let fileTokens = 0
  let fileCount = 0
  let imageCount = 0
  for (const block of content) {
    if (block.type === 'text') {
      textTokens += estimateTextTokens(block.text)
    } else if (block.type === 'file') {
      fileTokens += estimateTextTokens(filePlaceholderText(block))
      fileCount += 1
    } else {
      imageCount += 1
    }
  }
  return { textTokens, fileTokens, fileCount, imageCount }
}

/**
 * 估算一段内容的 token。
 *
 * 文本与文件占位文本计入 `tokens`；图片只记张数，同时计入 `unknownImages`——
 * 内容级估算没有图片口径，要用图片 token 请走 `estimateRequestTokens()` 的
 * `imageTokens` 选项。
 * @param content - 消息正文：字符串或内容块数组，公共正文与解析后正文都接受。
 * @returns 文本加占位文本的 token、文件与图片张数、未估算图片张数。
 */
export function estimateContentTokens(content: EstimableContent): ContentEstimate {
  const parts = contentParts(content)
  return Object.freeze({
    tokens: parts.textTokens + parts.fileTokens,
    images: parts.imageCount,
    files: parts.fileCount,
    unknownImages: parts.imageCount,
  })
}

/**
 * 估算一份工具声明的 token。
 *
 * 每个 schema 取 `JSON.stringify({ name, description, parameters })` 的文本估算，
 * 再求和；序列化之外的字段不参与。`undefined` 与空数组都是 0。
 * @param tools - 请求里的工具声明；没有工具时为 `undefined`。
 * @returns 这些工具声明的 token 之和。
 */
export function estimateToolSchemaTokens(tools: readonly ToolSchema[] | undefined): number {
  if (tools === undefined) return 0
  let total = 0
  for (const tool of tools) {
    const payload = { name: tool.name, description: tool.description, parameters: tool.parameters }
    total += estimateTextTokens(JSON.stringify(payload))
  }
  return total
}

/**
 * 估算一段消息历史的输入 token。
 *
 * 逐条消息累加正文（文本 + 文件占位文本），并把 assistant 消息里每个工具调用的
 * 名称与参数文本计入 `text`。图片只记张数，不猜 token。工具声明不在本函数里，
 * 需要整份请求时用 {@link estimateRequestTokens}。
 * @param messages - 按时间顺序的模型消息。
 * @returns 四类分项、总量与未估算的图片张数。
 */
export function estimateMessagesTokens(
  messages: readonly {
    readonly role: string
    readonly content: EstimableContent
    readonly toolCalls?: readonly ToolCall[]
  }[],
): TokenEstimate {
  let text = 0
  let files = 0
  let imageCount = 0
  for (const message of messages) {
    const parts = contentParts(message.content)
    text += parts.textTokens
    files += parts.fileTokens
    imageCount += parts.imageCount
    if (message.role === 'assistant' && message.toolCalls !== undefined) {
      for (const call of message.toolCalls) {
        text += estimateTextTokens(call.name) + estimateTextTokens(call.arguments)
      }
    }
  }
  return Object.freeze({
    text,
    files,
    tools: 0,
    images: 0,
    total: text + files,
    unknownImages: imageCount,
  })
}

/**
 * 估算一次请求的输入 token。
 *
 * 消息历史走 {@link estimateMessagesTokens}，再加上工具声明；图片张数只用于统计：
 * 给了 `options.imageTokens` 就把它当本次请求全部图片的估算总量记进 `images`，
 * 不乘张数；否则图片全部落在 `unknownImages` 里、不计入 `total`。assistant 消息
 * 携带的 `toolCalls` 参数计入 `text`。
 * @param request - 已解析的完整请求。
 * @param options - 可选的图片口径，给的是全部图片的估算总量。
 * @returns 四类分项、总量与未估算的图片张数。
 */
export function estimateRequestTokens(
  request: ResolvedChatRequest,
  options: RequestEstimateOptions = {},
): TokenEstimate {
  const messages = estimateMessagesTokens(request.messages)
  const tools = estimateToolSchemaTokens(request.tools)
  const imageTotal = countOf(options.imageTokens)
  const images = imageTotal ?? 0
  return Object.freeze({
    text: messages.text,
    files: messages.files,
    tools,
    images,
    total: messages.text + messages.files + tools + images,
    unknownImages: imageTotal === undefined ? messages.unknownImages : 0,
  })
}

/**
 * 把一份估计和上下文窗口拼成压力视图。
 * @param estimate - 被度量的估计。
 * @param partial - 总量是否漏掉了未估算的图片。
 * @param contextWindow - 候选窗口；不是有限正数时省略分母。
 * @returns 压力视图；没有可信窗口时只有 `estimate` 与 `partial`。
 */
function pressureOf(
  estimate: RecordedEstimate,
  partial: boolean,
  contextWindow: unknown,
): ContextPressure {
  const window = windowOf(contextWindow)
  if (window === undefined) return Object.freeze({ estimate, partial })
  return Object.freeze({
    estimate,
    contextWindow: window,
    ratio: estimate.total / window,
    remaining: window - estimate.total,
    partial,
  })
}

/**
 * 给一份请求估算加上上下文压力。
 *
 * 窗口是有限正数时才给 `ratio` 与 `remaining`；缺省、0、负数或非有限数时这两项
 * 省略，不编分母。`remaining` 为负表示已经超出窗口，本函数不裁剪成 0。
 * `partial` 来自 `estimate.unknownImages > 0`。
 * @param estimate - `estimateRequestTokens()` 的结果。
 * @param contextWindow - 上下文窗口；省略表示不知道窗口。
 * @returns 带完整分项的压力视图。
 */
export function contextPressure(estimate: TokenEstimate, contextWindow?: number): ContextPressure {
  const recorded = Object.freeze({ total: estimate.total, breakdown: estimate })
  return pressureOf(recorded, estimate.unknownImages > 0, contextWindow)
}

/**
 * 读一条 header 记录的完整分项。
 *
 * `text` / `files` / `tools` / `images` / `unknownImages` / `total` 每个都必须是
 * 有限且 ≥ 0 的数字；缺一个或坏一个就整块视为没有——不按 0 补缺。
 * @param raw - header 上的 `estimate` 原始值。
 * @returns 校验后的分项；形状或数字不合法时为 `undefined`。
 */
function recordedBreakdown(raw: unknown): TokenEstimate | undefined {
  if (!isPlainObject(raw)) return undefined
  const text = countOf(raw.text)
  const files = countOf(raw.files)
  const tools = countOf(raw.tools)
  const images = countOf(raw.images)
  const unknownImages = countOf(raw.unknownImages)
  const total = countOf(raw.total)
  if (
    text === undefined
    || files === undefined
    || tools === undefined
    || images === undefined
    || unknownImages === undefined
    || total === undefined
  ) return undefined
  return Object.freeze({ text, files, tools, images, total, unknownImages })
}

/**
 * 从一条 `request/header` 的数据里读出这一步的压力。
 *
 * 读三个可选字段：`estimate`（完整分项）、`estimatedInputTokens`（只有总量）、
 * `contextWindow`（分母）。分项优先；没有分项时用 `estimatedInputTokens` 当总量，
 * 不把总量摊到四类里。单个数字非法只丢那个字段；连总量都拼不出来时这一步不
 * 出现——既不抛错也不编数。
 * @param raw - `request/header` 的事件数据。
 * @returns 步序号与压力；没有可读总量或步序号非法时为 `undefined`。
 */
function recordedPressure(raw: unknown): SessionPressureStep | undefined {
  if (!isPlainObject(raw)) return undefined
  const step = countOf(raw.step)
  if (step === undefined) return undefined
  const breakdown = recordedBreakdown(raw.estimate)
  const estimated = countOf(raw.estimatedInputTokens)
  const total = breakdown?.total ?? estimated
  if (total === undefined) return undefined
  const estimate: RecordedEstimate = breakdown === undefined
    ? Object.freeze({ total })
    : Object.freeze({ total, breakdown })
  const partial = breakdown !== undefined && breakdown.unknownImages > 0
  return Object.freeze({ step, pressure: pressureOf(estimate, partial, raw.contextWindow) })
}

/**
 * 回放 record 事件，算出每一步的上下文压力。
 *
 * 只读 `request/header` 上的估计字段：有完整 `estimate` 就用它的分项与总量，
 * 只有 `estimatedInputTokens` 时只给总量、不给分项，`contextWindow` 给出分母。
 * 数字必须有限且 ≥ 0，否则相关字段不采用。`latest` 是最后一个可读步，`peak` 是
 * `total` 最大的一步（并列取靠前）。没有任何可读估计时返回 `{ steps: [] }`，
 * 不抛错。
 * @param events - 按 `seq` 递增的 record 事件。
 * @returns 每一步的压力、最后一步与峰值步。
 */
export function measureContext(events: readonly RecordEvent[]): SessionPressure {
  const steps: SessionPressureStep[] = []
  for (const event of events) {
    if (event.type !== 'request/header') continue
    const step = recordedPressure(event.data)
    if (step !== undefined) steps.push(step)
  }
  if (steps.length === 0) return Object.freeze({ steps: Object.freeze([]) })
  const latest = steps[steps.length - 1]?.pressure
  let peak = steps[0]?.pressure
  for (const step of steps) {
    if (peak !== undefined && step.pressure.estimate.total <= peak.estimate.total) continue
    peak = step.pressure
  }
  return Object.freeze({
    steps: Object.freeze(steps),
    ...(latest === undefined ? {} : { latest }),
    ...(peak === undefined ? {} : { peak }),
  })
}
