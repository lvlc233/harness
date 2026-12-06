/**
 * LLM service（`ctx.llm`）：拥有 provider 工厂注册表与展示用模型目录，按 route
 * 选择 provider，校验请求与调用参数后原样转发事件流，或把事件流聚合成一条
 * 完整回复。
 *
 * 模型能力分两面：`listModels()`/`resolveModel()` 读描述与配置合并出的目录，
 * 服务 `/api/models` 与 UI 列目录；`prepareCall()` 不再读这份静态目录，而是
 * await 适配器的 `resolveModel` 钩子，现场取该精确模型的调用能力。
 *
 * 本模块不持有任何模型连接，也不发 HTTP：provider 由外部注册，连接细节留在
 * provider 自己的闭包里。形状词汇在 `types.ts`。
 *
 * @module @new-harness/llm
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'
import { LlmError, LlmProviderError } from './types.ts'
import type {
  ChatReply,
  ChatRequest,
  FileBlock,
  FinishReason,
  ImageBlock,
  LlmCallControls,
  LlmModelInfo,
  LlmModelProbe,
  LlmModelResolver,
  LlmPreparedCall,
  LlmProvider,
  LlmProviderBuilder,
  LlmProviderConfig,
  LlmProviderDescriptor,
  LlmProviderInfo,
  LlmUsage,
  ModelRoute,
  ProviderFactory,
  ProviderId,
  ResolvedChatRequest,
  ResolvedImageBlock,
  StreamEvent,
  ToolCall,
} from './types.ts'

export * from './types.ts'

/**
 * 递归复制普通 JSON 数据（数组与普通对象逐层复制）；遇到 `Date`、`Map`、
 * `Set`、类实例等非普通对象时按路径抛错，而不是把它们复制成 `{}`。
 *
 * @param value - 待复制的值。
 * @param path - 该值在请求中的位置，从 `'request'` 起，用于错误消息。
 * @returns 与输入同形、与输入不共享引用的深拷贝。
 */
function copyData<T>(value: T, path: string = 'request'): T {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map((item: unknown, index: number) => copyData(item, `${path}[${index}]`)) as T
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    const name: unknown = (prototype as { constructor?: { name?: unknown } }).constructor?.name
    const label = typeof name === 'string' && name !== '' ? name : 'object'
    throw new LlmError(
      'LLM_INVALID_REQUEST',
      `${path} is a ${label}; ChatRequest must be plain JSON data`,
    )
  }
  const copy: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) copy[key] = copyData(item, `${path}.${key}`)
  return copy as T
}

/** 递归冻结普通数据，返回同一份引用。 */
function freezeData<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  for (const item of Object.values(value as Record<string, unknown>)) freezeData(item)
  return Object.freeze(value as object) as T
}

/** 抛出一个带说明的 `LLM_INVALID_REQUEST`。 */
function invalid(reason: string): never {
  throw new LlmError('LLM_INVALID_REQUEST', `invalid chat request: ${reason}`)
}

/** 非空字符串（去掉首尾空白后仍非空）。 */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/** 停止序列：非空数组，且每个元素都是非空字符串。 */
function isStopList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length > 0 && value.every((entry) => isNonEmptyString(entry))
}

/**
 * 判断一个附件引用是否具备最小形状；只拦明显笔误，不读存储。
 * @param value - 候选引用。
 * @returns 引用的 id/mediaType/sha256 非空且 size 为非负整数时为 true。
 */
function isAttachmentRef(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false
  const ref = value as { id?: unknown; mediaType?: unknown; size?: unknown; sha256?: unknown }
  return isNonEmptyString(ref.id)
    && isNonEmptyString(ref.mediaType)
    && isNonEmptyString(ref.sha256)
    && typeof ref.size === 'number'
    && Number.isInteger(ref.size)
    && ref.size >= 0
}

/**
 * 判断一个文件引用是否具备最小形状；文件比图片多一个必需的非空展示名。
 * @param value - 候选引用。
 * @returns 引用形状完整且 name 为非空字符串时为 true。
 */
function isFileAttachmentRef(value: unknown): boolean {
  if (!isAttachmentRef(value)) return false
  return isNonEmptyString((value as { name?: unknown }).name)
}

/**
 * 取出一张图片块里的内联字节。
 *
 * 适配器用它把「已解析的图片」和「还没解析的附件引用」在类型上分开：
 * 返回 undefined 表示这块必须由请求组装层先解析，adapter 不应直接发送。
 * @param block - 一条消息里的图片块。
 * @returns MIME 与 base64 字节；块只带附件引用时为 undefined。
 */
export function inlineImageData(
  block: ImageBlock | ResolvedImageBlock,
): { readonly mediaType: string; readonly data: string } | undefined {
  if (!('data' in block)) return undefined
  return { mediaType: block.mediaType, data: block.data }
}

/**
 * 一张图片在不支持图片的角色（`tool`、`assistant` 等）上的确定性占位文本。
 *
 * tool 结果与 assistant 回复的 wire 形状只接受文本，图片不能塞 base64，也不能
 * 被悄悄丢掉：两者都换成同一形状的文本——带附件引用时是 `[image <id>]`，兼容
 * 的内联块没有稳定 id，用 `[image <mediaType>]`。user 消息不走这里，仍按各
 * 适配器的图片块映射发送。
 * @param block - 一条消息里的图片块。
 * @returns 交给模型的占位文本。
 */
export function imagePlaceholderText(block: ImageBlock | ResolvedImageBlock): string {
  return 'attachment' in block ? `[image ${block.attachment.id}]` : `[image ${block.mediaType}]`
}

/**
 * 一份文件块在任意角色上的确定性占位文本。
 *
 * 文件字节不进请求：user 消息由 `buildRequest()` 先换成本函数的文本，其它角色
 * 由适配器换；两处形状一致——带上引用时是 `[file <name>]`，没有展示名时退回
 * `[file <id>]`。这样日志里的引用能重建模型看到的文本。
 * @param block - 一条消息里的文件块。
 * @returns 交给模型的占位文本。
 */
export function filePlaceholderText(block: FileBlock): string {
  const label = isNonEmptyString(block.attachment.name) ? block.attachment.name : block.attachment.id
  return `[file ${label}]`
}

/**
 * 校验一条消息的正文：字符串直接通过，块数组必须非空且每块形状合法。
 *
 * 只拦形状，不判语义：哪种角色能带图、某个端点接不接受图片由适配器决定。
 * @param role - 该消息的角色，用于错误消息。
 * @param content - 待校验的正文。
 */
function assertValidContent(role: string, content: unknown, resolved = false): void {
  if (typeof content === 'string') return
  if (!Array.isArray(content)) {
    invalid(`role="${role}" content must be a string or an array of content blocks`)
  }
  if (content.length === 0) invalid('content blocks must not be empty')
  for (const block of content as readonly Record<string, unknown>[]) {
    if (block?.type === 'text') {
      if (typeof block.text !== 'string') invalid('text blocks require a string text')
      continue
    }
    if (block?.type === 'image') {
      if (resolved) {
        if (isNonEmptyString(block.mediaType) && isNonEmptyString(block.data)) continue
        if (role !== 'user' && isAttachmentRef(block.attachment)) continue
        invalid('resolved image blocks require a non-empty mediaType and base64 data')
      }
      // 公共请求只接受附件引用；内联字节是组装层交给 provider 的边界形状。
      if (isAttachmentRef(block.attachment)) continue
      invalid('image blocks require an attachment reference')
    }
    if (block?.type === 'file') {
      // 文件块只带附件引用；字节永远不进请求，适配器/组装层映射成文本占位。
      if (isFileAttachmentRef(block.attachment)) continue
      invalid('file blocks require a stored file attachment reference')
    }
    invalid(`unsupported content block type "${String(block?.type)}"`)
  }
}

/** 校验请求的最小契约；只拦调用方笔误，不替 provider 判断模型语义。 */
function assertValidRequest(request: ChatRequest, resolved = false): void {
  if (!isNonEmptyString(request.route?.provider)) invalid('route.provider must be a non-empty string')
  if (!isNonEmptyString(request.route?.model)) invalid('route.model must be a non-empty string')
  if (!Array.isArray(request.messages) || request.messages.length === 0) {
    invalid('messages must contain at least one message')
  }
  for (const message of request.messages) {
    // 正文必填：字符串或非空内容块数组，形状不对时在到达 provider 前拦下。
    assertValidContent(message.role, message.content, resolved)
    // tool 结果必须能对回某次调用，否则 provider 无法把它接进对话。
    if (message.role === 'tool' && !isNonEmptyString(message.toolCallId)) {
      invalid('role="tool" messages require a non-empty toolCallId')
    }
    if (message.toolCalls !== undefined) {
      if (message.role !== 'assistant') {
        invalid('toolCalls are only valid on role="assistant" messages')
      }
      if (!Array.isArray(message.toolCalls)) invalid('toolCalls must be an array')
      for (const call of message.toolCalls) {
        if (!isNonEmptyString(call?.callId)) invalid('toolCalls[].callId must be a non-empty string')
        if (!isNonEmptyString(call?.name)) invalid('toolCalls[].name must be a non-empty string')
        if (typeof call?.arguments !== 'string') invalid('toolCalls[].arguments must be a string')
      }
    }
  }
  if (request.maxTokens !== undefined) {
    if (!Number.isInteger(request.maxTokens) || request.maxTokens <= 0) {
      invalid('maxTokens must be a positive integer')
    }
  }
  if (request.temperature !== undefined) {
    if (
      typeof request.temperature !== 'number'
      || !Number.isFinite(request.temperature)
      || request.temperature < 0
      || request.temperature > 2
    ) {
      invalid('temperature must be a number within [0,2]')
    }
  }
  if (request.reasoningEffort !== undefined && !isNonEmptyString(request.reasoningEffort)) {
    invalid('reasoningEffort must be a non-empty string')
  }
  if (request.stop !== undefined && !isStopList(request.stop)) {
    invalid('stop must be a non-empty array of non-empty strings')
  }
}

/** 把 provider 抛出的任意错误包成 `LLM_PROVIDER_FAILED`，保留原始说明与失败码。 */
function providerFailure(route: ModelRoute, error: unknown): LlmError {
  const detail = error instanceof Error ? error.message : String(error)
  return new LlmError(
    'LLM_PROVIDER_FAILED',
    `provider "${route.provider}" failed: ${detail}`,
    { code: 'PROVIDER_ERROR', message: detail },
  )
}

/** 是否为终止事件：`done`、`error` 或 `aborted`。 */
function isTerminalEvent(event: StreamEvent): boolean {
  return event.type === 'done' || event.type === 'error' || event.type === 'aborted'
}

/** 错误是否来自取消：信号已中止，或错误本身是 AbortError。 */
function isAbort(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted === true) return true
  return error instanceof Error && error.name === 'AbortError'
}

/**
 * 把 provider 抛出的错误翻译成终止事件。
 *
 * `LlmProviderError` 的码原样保留；其它错误归为 `PROVIDER_ERROR`，消息沿用
 * `provider "<id>" failed: <detail>` 的形状；取消优先判断，统一落成 `ABORTED`。
 * @param route - 本次调用的 route，用于消息里的 provider 名。
 * @param error - provider 抛出的错误。
 * @param signal - 调用方给的取消信号；已中止时按取消处理。
 * @returns 一条 `error` 或 `aborted` 终止事件。
 */
function failureEvent(
  route: ModelRoute,
  error: unknown,
  signal: AbortSignal | undefined,
): StreamEvent {
  const detail = error instanceof Error ? error.message : String(error)
  if (isAbort(error, signal)) {
    return Object.freeze({
      type: 'aborted',
      code: 'ABORTED',
      message: `provider "${route.provider}" aborted: ${detail}`,
    })
  }
  if (error instanceof LlmProviderError) {
    return Object.freeze({ type: 'error', code: error.code, message: error.message })
  }
  return Object.freeze({
    type: 'error',
    code: 'PROVIDER_ERROR',
    message: `provider "${route.provider}" failed: ${detail}`,
  })
}

/** 没有终止事件时补上的合成错误。 */
const MISSING_TERMINAL: StreamEvent = Object.freeze({
  type: 'error',
  code: 'PROVIDER_ERROR',
  message: 'provider stream ended without a terminal event',
})

/** 空的 provider 配置；冻结后共享，避免每次构建时新建对象。 */
const EMPTY_CONFIG: LlmProviderConfig = Object.freeze({})

/** 规范化后的 provider 描述：只保留已声明的字段，模型目录已冻结。 */
interface ProviderDescriptor {
  /** provider 身份。 */
  readonly id: ProviderId
  /** 给用户看的名称。 */
  readonly label?: string
  /** 设置界面里的配置键。 */
  readonly settingsKey?: string
  /** 默认 baseURL。 */
  readonly defaultBaseURL?: string
  /** 可提供 baseURL 的环境变量名。 */
  readonly baseURLEnv?: readonly string[]
  /** 可提供 API key 的环境变量名。 */
  readonly apiKeyEnv?: readonly string[]
  /** 描述里声明的模型目录；只服务展示面。 */
  readonly models: readonly LlmModelInfo[]
  /** 调用面：向适配器现场取精确模型能力；没有时省略。 */
  readonly resolveModel?: LlmModelResolver
  /** 描述里声明的端点探测；不支持发现时省略。 */
  readonly probeModels?: LlmModelProbe
}

/** 注册表里一条 provider 记录：工厂或构建器、静态描述与配置结果。 */
interface ProviderRegistration {
  /** `register()` 路径的工厂；与 `builder` 恰有一个生效。 */
  factory?: ProviderFactory
  /** `mountProvider()` 路径的构建器。 */
  builder?: LlmProviderBuilder
  /** `mountProvider()` 提供的静态描述；`register()` 路径没有。 */
  descriptor?: ProviderDescriptor
  /** 当前生效的配置；未配置时是 {@link EMPTY_CONFIG}。 */
  config: LlmProviderConfig
  /** 配置校验失败的原因；有值时该 provider 不可用。 */
  configError?: string
  /** 描述目录与配置目录按 id 合并后的结果。 */
  models: readonly LlmModelInfo[]
}

/** 把一个模型的元数据复制成内部对象并冻结；未声明的可选字段不出现。 */
function normalizeModel(model: LlmModelInfo): LlmModelInfo {
  const efforts = model.reasoningEfforts?.map((effort) => Object.freeze({
    id: effort.id,
    ...(effort.label === undefined ? {} : { label: effort.label }),
  }))
  return Object.freeze({
    id: model.id,
    ...(model.label === undefined ? {} : { label: model.label }),
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
    ...(efforts === undefined ? {} : { reasoningEfforts: Object.freeze(efforts) }),
    ...(model.inputModalities === undefined
      ? {}
      : { inputModalities: Object.freeze([...model.inputModalities]) }),
    ...(model.systemPromptUpdate === undefined
      ? {}
      : { systemPromptUpdate: model.systemPromptUpdate }),
  })
}

/** 复制并冻结一份配置；未声明的可选字段不出现。 */
function normalizeConfig(config: LlmProviderConfig | undefined): LlmProviderConfig {
  if (config === undefined) return EMPTY_CONFIG
  return Object.freeze({
    ...(config.baseURL === undefined ? {} : { baseURL: config.baseURL }),
    ...(config.apiKeyEnv === undefined ? {} : { apiKeyEnv: config.apiKeyEnv }),
    ...(config.models === undefined
      ? {}
      : { models: Object.freeze(config.models.map((model) => normalizeModel(model))) }),
    ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }),
    ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
    ...(config.temperature === undefined ? {} : { temperature: config.temperature }),
  })
}

/** 复制并冻结一份描述；模型目录逐项规范化。 */
function normalizeDescriptor(descriptor: LlmProviderDescriptor): ProviderDescriptor {
  return Object.freeze({
    id: descriptor.id,
    ...(descriptor.label === undefined ? {} : { label: descriptor.label }),
    ...(descriptor.settingsKey === undefined ? {} : { settingsKey: descriptor.settingsKey }),
    ...(descriptor.defaultBaseURL === undefined
      ? {}
      : { defaultBaseURL: descriptor.defaultBaseURL }),
    ...(descriptor.baseURLEnv === undefined
      ? {}
      : { baseURLEnv: Object.freeze([...descriptor.baseURLEnv]) }),
    ...(descriptor.apiKeyEnv === undefined
      ? {}
      : { apiKeyEnv: Object.freeze([...descriptor.apiKeyEnv]) }),
    models: Object.freeze((descriptor.models ?? []).map((model) => normalizeModel(model))),
    ...(descriptor.resolveModel === undefined
      ? {}
      : { resolveModel: descriptor.resolveModel }),
    ...(descriptor.probeModels === undefined
      ? {}
      : { probeModels: descriptor.probeModels }),
  })
}

/**
 * 校验模型目录，返回第一个问题；目录合法时返回 undefined。
 *
 * 只做结构校验：字段类型、正整数、枚举取值、同一模型内力度 id 不重复。
 */
function modelCatalogError(models: unknown, field: string): string | undefined {
  if (!Array.isArray(models)) return `${field} must be an array`
  for (const [index, model] of models.entries()) {
    const at = `${field}[${index}]`
    if (model === null || typeof model !== 'object') return `${at} must be a model object`
    const candidate = model as LlmModelInfo
    if (!isNonEmptyString(candidate.id)) return `${at}.id must be a non-empty string`
    if (candidate.label !== undefined && !isNonEmptyString(candidate.label)) {
      return `${at}.label must be a non-empty string`
    }
    if (
      candidate.contextWindow !== undefined
      && (!Number.isInteger(candidate.contextWindow) || candidate.contextWindow <= 0)
    ) {
      return `${at}.contextWindow must be a positive integer`
    }
    if (
      candidate.maxOutputTokens !== undefined
      && (!Number.isInteger(candidate.maxOutputTokens) || candidate.maxOutputTokens <= 0)
    ) {
      return `${at}.maxOutputTokens must be a positive integer`
    }
    if (candidate.reasoningEfforts !== undefined) {
      if (!Array.isArray(candidate.reasoningEfforts)) return `${at}.reasoningEfforts must be an array`
      const seen = new Set<string>()
      for (const [effortIndex, effort] of candidate.reasoningEfforts.entries()) {
        const effortAt = `${at}.reasoningEfforts[${effortIndex}]`
        if (effort === null || typeof effort !== 'object') {
          return `${effortAt} must be a reasoning effort object`
        }
        if (!isNonEmptyString(effort.id)) return `${effortAt}.id must be a non-empty string`
        if (effort.label !== undefined && !isNonEmptyString(effort.label)) {
          return `${effortAt}.label must be a non-empty string`
        }
        if (seen.has(effort.id)) return `${effortAt}.id "${effort.id}" is duplicated`
        seen.add(effort.id)
      }
    }
    if (candidate.inputModalities !== undefined) {
      if (!Array.isArray(candidate.inputModalities)) {
        return `${at}.inputModalities must be an array`
      }
      for (const modality of candidate.inputModalities) {
        if (modality !== 'text' && modality !== 'image') {
          return `${at}.inputModalities may only contain "text" or "image"`
        }
      }
    }
    if (
      candidate.systemPromptUpdate !== undefined
      && candidate.systemPromptUpdate !== 'in-history'
      && candidate.systemPromptUpdate !== 'leading'
    ) {
      return `${at}.systemPromptUpdate must be "in-history" or "leading"`
    }
  }
  return undefined
}

/** 校验一份 provider 描述，返回第一个问题；合法时返回 undefined。 */
function descriptorError(descriptor: LlmProviderDescriptor): string | undefined {
  if (descriptor === null || typeof descriptor !== 'object') return 'descriptor must be an object'
  if (!isNonEmptyString(descriptor.id)) return 'descriptor.id must be a non-empty string'
  for (const key of ['label', 'settingsKey', 'defaultBaseURL'] as const) {
    const value: unknown = descriptor[key]
    if (value !== undefined && !isNonEmptyString(value)) {
      return `descriptor.${key} must be a non-empty string`
    }
  }
  for (const key of ['baseURLEnv', 'apiKeyEnv'] as const) {
    const value: unknown = descriptor[key]
    if (value === undefined) continue
    if (!Array.isArray(value)) return `descriptor.${key} must be an array`
    for (const entry of value as unknown[]) {
      if (!isNonEmptyString(entry)) return `descriptor.${key}[] must be non-empty strings`
    }
  }
  if (descriptor.models !== undefined) {
    const issue = modelCatalogError(descriptor.models, 'descriptor.models')
    if (issue !== undefined) return issue
  }
  if (descriptor.resolveModel !== undefined && typeof descriptor.resolveModel !== 'function') {
    return 'descriptor.resolveModel must be a function'
  }
  if (descriptor.probeModels !== undefined && typeof descriptor.probeModels !== 'function') {
    return 'descriptor.probeModels must be a function'
  }
  return undefined
}

/**
 * 校验一份 provider 配置，返回第一个问题；合法时返回 undefined。
 *
 * 三个生成参数默认值的校验与 `assertValidControls()` 同口径：力度非空、
 * `maxTokens` 正整数、`temperature` 在 [0,2] 内。
 */
function configError(config: LlmProviderConfig): string | undefined {
  if (config === null || typeof config !== 'object') return 'config must be an object'
  if (config.baseURL !== undefined) {
    if (!isNonEmptyString(config.baseURL)) return 'config.baseURL must be a non-empty string'
    if (!/^https?:\/\//.test(config.baseURL)) {
      return 'config.baseURL must start with "http://" or "https://"'
    }
  }
  if (config.apiKeyEnv !== undefined && !isNonEmptyString(config.apiKeyEnv)) {
    return 'config.apiKeyEnv must be a non-empty string'
  }
  if (config.models !== undefined) {
    const issue = modelCatalogError(config.models, 'config.models')
    if (issue !== undefined) return issue
  }
  if (config.reasoningEffort !== undefined && !isNonEmptyString(config.reasoningEffort)) {
    return 'config.reasoningEffort must be a non-empty string'
  }
  if (
    config.maxTokens !== undefined
    && (!Number.isInteger(config.maxTokens) || config.maxTokens <= 0)
  ) {
    return 'config.maxTokens must be a positive integer'
  }
  if (
    config.temperature !== undefined
    && (typeof config.temperature !== 'number'
      || !Number.isFinite(config.temperature)
      || config.temperature < 0
      || config.temperature > 2)
  ) {
    return 'config.temperature must be a number within [0,2]'
  }
  return undefined
}

/**
 * 按 id 合并两份模型目录：同 id 用 `extra` 的整项覆盖，新 id 追加在后。
 *
 * 注册表合并描述目录与配置目录、适配器在自己的 `resolveModel` 钩子里把
 * `config.models` 叠到描述目录上，都走同一套规则，两边看到的目录形状一致。
 * @param base - 先出现的目录，通常来自描述里的 `models`。
 * @param extra - 后出现的目录，通常来自配置里的 `models`；省略时只复制 `base`。
 * @returns 冻结的合并结果；同 id 保留 `extra` 的整项，不逐字段合并。
 */
export function mergeModelCatalog(
  base: readonly LlmModelInfo[],
  extra: readonly LlmModelInfo[] | undefined,
): readonly LlmModelInfo[] {
  const merged = [...base]
  const at = new Map(merged.map((model, index) => [model.id, index]))
  for (const model of extra ?? []) {
    const index = at.get(model.id)
    if (index === undefined) {
      at.set(model.id, merged.length)
      merged.push(model)
    } else {
      merged[index] = model
    }
  }
  return Object.freeze(merged)
}

/** 校验调用参数；失败抛 `LLM_INVALID_CALL_CONFIG`。 */
function assertValidControls(controls: LlmCallControls | undefined): void {
  if (controls === undefined) return
  if (controls.reasoningEffort !== undefined && !isNonEmptyString(controls.reasoningEffort)) {
    throw new LlmError(
      'LLM_INVALID_CALL_CONFIG',
      'invalid call config: reasoningEffort must be a non-empty string',
    )
  }
  if (
    controls.maxTokens !== undefined
    && (!Number.isInteger(controls.maxTokens) || controls.maxTokens <= 0)
  ) {
    throw new LlmError(
      'LLM_INVALID_CALL_CONFIG',
      'invalid call config: maxTokens must be a positive integer',
    )
  }
  if (
    controls.temperature !== undefined
    && (typeof controls.temperature !== 'number'
      || !Number.isFinite(controls.temperature)
      || controls.temperature < 0
      || controls.temperature > 2)
  ) {
    throw new LlmError(
      'LLM_INVALID_CALL_CONFIG',
      'invalid call config: temperature must be a number within [0,2]',
    )
  }
  if (controls.stop !== undefined && !isStopList(controls.stop)) {
    throw new LlmError(
      'LLM_INVALID_CALL_CONFIG',
      'invalid call config: stop must be a non-empty array of non-empty strings',
    )
  }
}

/**
 * 构造一个与 DOM/Node 无关的 AbortError。
 * @returns `name === 'AbortError'` 的错误。
 */
function abortError(): Error {
  const error = new Error('call cancelled')
  error.name = 'AbortError'
  return error
}

/**
 * 调用前检查取消信号；已取消时抛 AbortError。
 * @param signal - 调用方传入的信号。
 */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortError()
}

/**
 * 挂载为 `ctx.llm` 的 provider 注册表，同时持有静态模型目录与配置状态。
 *
 * provider 由外部注册；同一 provider 后注册者覆盖先注册者。注册绑定在
 * 调用方 fiber 上，fiber 销毁时对应注册一并移除。
 */
export class LlmRegistry extends Service {
  private registrations = new Map<ProviderId, ProviderRegistration>()

  /**
   * 在本 context 上提供 `llm` service。
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'llm')
  }

  /**
   * 注册一个 provider；返回注销函数。同一 provider 重复注册时后者覆盖。
   *
   * 注销只移除本次注册的那个工厂：若它已被后来的注册覆盖，
   * 注销不会回滚到被覆盖的旧工厂。
   * @param provider - provider 身份；与 `route.provider` 对应。
   * @param factory - 为一次调用构建 provider。
   * @returns 注销函数；重复调用无副作用。
   */
  register(provider: ProviderId, factory: ProviderFactory): () => void {
    // 用独立对象做身份，避免同一个工厂函数注册两次时互相误删。
    const registration: ProviderRegistration = {
      factory,
      config: EMPTY_CONFIG,
      models: Object.freeze([]),
    }
    return this.install(provider, registration)
  }

  /**
   * 按静态描述挂载 provider；返回注销函数。
   *
   * 描述先做结构校验，非法时同步抛 `LLM_INVALID_REQUEST` 并点名字段；
   * 同一 id 后挂载者覆盖先挂载者。给出 `config` 时按与 `configure()`
   * 相同的规则校验：合法则立即生效，非法只记录 error、不抛错。
   * @param descriptor - provider 的静态描述（身份、环境变量名、模型目录）。
   * @param build - 每次调用构建 provider 的构建器。
   * @param config - 可选的初始配置；省略时视为已配置。
   * @returns 注销函数；只摘掉本次挂载，重复调用无副作用。
   */
  mountProvider(
    descriptor: LlmProviderDescriptor,
    build: LlmProviderBuilder,
    config?: LlmProviderConfig,
  ): () => void {
    const issue = descriptorError(descriptor)
    if (issue !== undefined) {
      throw new LlmError('LLM_INVALID_REQUEST', `invalid provider descriptor: ${issue}`)
    }
    if (typeof build !== 'function') {
      throw new LlmError(
        'LLM_INVALID_REQUEST',
        'invalid provider descriptor: build must be a function',
      )
    }
    const normalized = normalizeDescriptor(descriptor)
    const registration: ProviderRegistration = {
      builder: build,
      descriptor: normalized,
      config: EMPTY_CONFIG,
      models: mergeModelCatalog(normalized.models, undefined),
    }
    if (config !== undefined) {
      const problem = configError(config)
      if (problem === undefined) {
        registration.config = normalizeConfig(config)
        registration.models = mergeModelCatalog(normalized.models, registration.config.models)
      } else {
        registration.configError = `invalid provider config: ${problem}`
      }
    }
    return this.install(descriptor.id, registration)
  }

  /**
   * 更新一个已注册 provider 的配置，并返回它更新后的视图。
   *
   * 配置非法时不抛错，而是把原因记进 `error` 并把 `configured` 置为 false；
   * 该 provider 在重新配置成功前不可用，其它 provider 不受影响。
   * 合法时替换配置、清掉 error。provider 不存在时抛 `LLM_NO_PROVIDER`。
   * @param provider - 已注册的 provider 身份。
   * @param config - 新配置；只含 baseURL、密钥环境变量名与模型目录覆盖。
   * @returns 该 provider 更新后的视图。
   */
  configure(provider: ProviderId, config: LlmProviderConfig): LlmProviderInfo {
    const registration = this.registrations.get(provider)
    if (registration === undefined) {
      throw new LlmError('LLM_NO_PROVIDER', `no llm provider registered for "${provider}"`)
    }
    const problem = configError(config)
    if (problem !== undefined) {
      registration.configError = `invalid provider config: ${problem}`
      return this.describe(provider)
    }
    registration.config = normalizeConfig(config)
    registration.configError = undefined
    registration.models = mergeModelCatalog(
      registration.descriptor?.models ?? [],
      registration.config.models,
    )
    return this.describe(provider)
  }

  /**
   * 列出全部已注册 provider 的视图，按首次注册顺序。
   *
   * 每项包含静态描述、描述与配置合并后的模型目录，以及配置状态；
   * 不含任何密钥，只含密钥所在的环境变量名。
   * @returns 冻结的 provider 视图列表。
   */
  listProviders(): readonly LlmProviderInfo[] {
    return Object.freeze(
      [...this.registrations.keys()].map((provider) => this.describe(provider)),
    )
  }

  /**
   * 列出模型目录。
   *
   * 给定 provider 时返回它自己的合并目录；provider 不存在时抛
   * `LLM_NO_PROVIDER`。不给定 provider 时按注册顺序串起全部目录，
   * 同 id 只保留首次出现的那个。
   * @param provider - 可选的 provider 身份。
   * @returns 冻结的模型元数据列表。
   */
  listModels(provider?: ProviderId): readonly LlmModelInfo[] {
    if (provider !== undefined) {
      const registration = this.registrations.get(provider)
      if (registration === undefined) {
        throw new LlmError('LLM_NO_PROVIDER', `no llm provider registered for "${provider}"`)
      }
      return registration.models
    }
    const merged: LlmModelInfo[] = []
    const seen = new Set<string>()
    for (const registration of this.registrations.values()) {
      for (const model of registration.models) {
        if (seen.has(model.id)) continue
        seen.add(model.id)
        merged.push(model)
      }
    }
    return Object.freeze(merged)
  }

  /**
   * 向 provider 端点探测它实际提供哪些模型。
   *
   * 探测由描述里的 `probeModels` 完成：未注册的 provider 抛
   * `LLM_NO_PROVIDER`，描述里没有探测函数的抛 `LLM_DISCOVERY_UNSUPPORTED`，
   * 配置已被判为失败时抛 `LLM_PROVIDER_CONFIG`。探测抛出的错误统一转成
   * `LLM_PROVIDER_FAILED` 并在 `failure` 里带上分类码；探测成功时结果按与
   * 目录相同的规则做结构校验，校验不过也按 provider 失败处理，不做部分采纳。
   * @param provider - 要探测的 provider 身份。
   * @returns 冻结的模型元数据列表；端点返回空列表时就是空数组。
   */
  async discoverModels(provider: ProviderId): Promise<readonly LlmModelInfo[]> {
    const registration = this.registrations.get(provider)
    if (registration === undefined) {
      throw new LlmError('LLM_NO_PROVIDER', `no llm provider registered for "${provider}"`)
    }
    const probe = registration.descriptor?.probeModels
    if (probe === undefined) {
      throw new LlmError(
        'LLM_DISCOVERY_UNSUPPORTED',
        `provider "${provider}" does not support model discovery`,
      )
    }
    if (registration.configError !== undefined) {
      throw new LlmError(
        'LLM_PROVIDER_CONFIG',
        `provider "${provider}" is not configured: ${registration.configError}`,
      )
    }
    let discovered: readonly LlmModelInfo[]
    try {
      discovered = await probe({ route: { provider }, config: registration.config })
    } catch (error) {
      if (error instanceof LlmProviderError) {
        throw new LlmError(
          'LLM_PROVIDER_FAILED',
          `provider "${provider}" model discovery failed: ${error.message}`,
          { code: error.code, message: error.message },
        )
      }
      throw providerFailure({ provider, model: '' }, error)
    }
    const issue = modelCatalogError(discovered, 'discovered models')
    if (issue !== undefined) {
      throw new LlmError(
        'LLM_PROVIDER_FAILED',
        `provider "${provider}" returned an invalid model catalog: ${issue}`,
        { code: 'PROVIDER_ERROR', message: issue },
      )
    }
    return Object.freeze(discovered.map((model) => normalizeModel(model)))
  }

  /**
   * 在 route 所属 provider 的合并目录里按模型 id 查找。
   *
   * 这是展示面：`/api/models` 与 UI 列目录用它读出描述与配置合并后的目录。
   * 调用面不走这里——`prepareCall()` 向适配器的 `resolveModel` 钩子现场取
   * 精确能力。provider 未注册或模型未列入目录时返回 undefined，不抛错：
   * 目录是元数据，不是白名单。
   * @param route - 要解析的 route。
   * @returns 命中的模型元数据，或 undefined。
   */
  resolveModel(route: ModelRoute): LlmModelInfo | undefined {
    const registration = this.registrations.get(route.provider)
    return registration?.models.find((model) => model.id === route.model)
  }

  /**
   * 向适配器现场取一次精确模型能力。
   *
   * 没有 `resolveModel` 钩子、模型未被适配器识别（返回 undefined）时返回
   * undefined，调用面就按「模型未列出」处理。钩子抛出的分类失败与返回的
   * 非法结构都按 provider 失败抛出，不悄悄降级成「未列出」：能力查不到和
   * 适配器坏了是两件事。
   * @param route - 本次要调用的 route。
   * @param registration - 该 route 的注册记录；未注册时 undefined。
   * @returns 冻结的模型能力，或 undefined。
   */
  private async resolveCallModel(
    route: ModelRoute,
    registration: ProviderRegistration | undefined,
    signal?: AbortSignal,
  ): Promise<LlmModelInfo | undefined> {
    const resolver = registration?.descriptor?.resolveModel
    if (registration === undefined || resolver === undefined) return undefined
    throwIfAborted(signal)
    let resolved: LlmModelInfo | undefined
    try {
      resolved = await resolver({ model: route.model, config: registration.config, ...(signal === undefined ? {} : { signal }) })
    } catch (error) {
      // 取消不是 provider 失败：原样抛 AbortError，让 loop 记 cancelled。
      if (signal?.aborted === true) throw abortError()
      if (error instanceof LlmProviderError) {
        throw new LlmError(
          'LLM_PROVIDER_FAILED',
          `provider "${route.provider}" model capability lookup failed: ${error.message}`,
          { code: error.code, message: error.message },
        )
      }
      throw providerFailure(route, error)
    }
    if (resolved === undefined) return undefined
    throwIfAborted(signal)
    const issue = modelCatalogError([resolved], 'resolved model')
    if (issue !== undefined) {
      throw new LlmError(
        'LLM_PROVIDER_FAILED',
        `provider "${route.provider}" returned invalid model capability: ${issue}`,
        { code: 'PROVIDER_ERROR', message: issue },
      )
    }
    if (resolved.id !== route.model) {
      const message = `resolved model "${resolved.id}" for requested model "${route.model}"`
      throw new LlmError(
        'LLM_PROVIDER_FAILED',
        `provider "${route.provider}" returned ${message}`,
        { code: 'PROVIDER_ERROR', message },
      )
    }
    return normalizeModel(resolved)
  }

  /**
   * 校验调用参数并组装成一份可直接用于调用的参数。
   *
   * 控制参数本身先校验：`reasoningEffort` 给出时必须非空，`maxTokens`
   * 给出时必须是正整数，`temperature` 给出时必须在 [0,2] 内，`stop` 给出时
   * 必须是非空数组且每个元素非空，否则抛 `LLM_INVALID_CALL_CONFIG`。
   *
   * 模型能力来自适配器：先 `await` 描述里 `resolveModel` 钩子的返回值，
   * 拿它做 `maxTokens` 上限与 `reasoningEfforts` 校验，不再读注册表里的静态
   * 展示目录。适配器没有钩子或返回 undefined 时按「模型未列出」处理：controls
   * 原样返回，不做模型级校验；provider 配置默认值仍然生效。
   *
   * 合并顺序：`maxTokens` 是显式 controls > 模型 `maxOutputTokens` > provider
   * 配置默认值；`reasoningEffort` 与 `temperature` 是显式 controls > provider
   * 配置默认值。`stop` 不参与分层合并：只有显式 controls 提供，provider 配置
   * 与模型能力都不补默认值，数组会被复制并冻结。模型已解析时：声明的推理力度
   * 必须命中，`maxOutputTokens` 是硬上限并拒绝超限值。全部缺席的值保持
   * undefined，不猜默认。
   * @param route - 本次要调用的 route。
   * @param controls - 可选的调用控制参数。
   * @param signal - 可选的取消信号；能力查询与调用都可被取消。
   * @returns 冻结的调用参数。
   */
  async prepareCall(route: ModelRoute, controls?: LlmCallControls, signal?: AbortSignal): Promise<LlmPreparedCall> {
    assertValidControls(controls)
    throwIfAborted(signal)
    const registration = this.registrations.get(route.provider)
    const defaults = registration?.config
    const model = await this.resolveCallModel(route, registration, signal)
    const callRoute: ModelRoute = Object.freeze({
      provider: route.provider,
      model: route.model,
    })
    // stop 只来自显式 controls；复制一份并冻结，避免与调用方共享可变数组。
    const stop = controls?.stop === undefined ? undefined : Object.freeze([...controls.stop])
    // 显式值先于 provider 默认值；两者都没有时才落到模型能力。
    const effort = controls?.reasoningEffort ?? defaults?.reasoningEffort
    const temperature = controls?.temperature ?? defaults?.temperature
    const requestedMaxTokens = controls?.maxTokens ?? defaults?.maxTokens
    if (model === undefined) {
      return Object.freeze({
        route: callRoute,
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
        ...(requestedMaxTokens === undefined ? {} : { maxTokens: requestedMaxTokens }),
        ...(temperature === undefined ? {} : { temperature }),
        ...(stop === undefined ? {} : { stop }),
      })
    }
    const efforts = model.reasoningEfforts
    if (effort !== undefined && efforts !== undefined && efforts.length > 0) {
      if (!efforts.some((candidate) => candidate.id === effort)) {
        const available = efforts.map((candidate) => candidate.id).join(', ')
        throw new LlmError(
          'LLM_INVALID_CALL_CONFIG',
          `invalid call config: reasoningEffort "${effort}" is not available for model "${route.model}"; available: ${available}`,
        )
      }
    }
    // maxTokens 按 DSH 顺序：显式 > 模型上限 > provider 默认。
    const explicitMaxTokens = controls?.maxTokens
    let maxTokens: number | undefined
    if (explicitMaxTokens !== undefined) {
      if (model.maxOutputTokens !== undefined && explicitMaxTokens > model.maxOutputTokens) {
        throw new LlmError(
          'LLM_INVALID_CALL_CONFIG',
          `invalid call config: maxTokens ${explicitMaxTokens} exceeds maxOutputTokens ${model.maxOutputTokens} of model "${route.model}"`,
        )
      }
      maxTokens = explicitMaxTokens
    } else if (model.maxOutputTokens !== undefined) {
      maxTokens = model.maxOutputTokens
    } else {
      maxTokens = defaults?.maxTokens
    }
    return Object.freeze({
      route: callRoute,
      model,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(temperature === undefined ? {} : { temperature }),
      ...(stop === undefined ? {} : { stop }),
    })
  }

  /**
   * 是否已有该 route 可用的 provider。
   *
   * 只按 `route.provider` 判断：已注册且配置没有失败才算可用；
   * `route.model` 由 provider 工厂自己解释。`register()` 注册的 provider
   * 没有配置面，始终算可用。
   * @param route - 待检查的 route。
   * @returns 该 provider 已注册且可用时为 true。
   */
  has(route: ModelRoute): boolean {
    const registration = this.registrations.get(route.provider)
    return registration !== undefined && registration.configError === undefined
  }

  /**
   * 校验并流式调用。
   *
   * 校验与 provider 查找在调用时同步完成，失败直接抛错（调用方错误）；provider
   * 已注册但配置失败时抛 `LLM_PROVIDER_CONFIG`（不是 `LLM_NO_PROVIDER`）。
   * 返回的流一旦开始被迭代，就必然以且仅以一个终止事件结束：
   * provider 正常结束但没有终止事件时补一条 `error`（`PROVIDER_ERROR`）；
   * provider 抛 `LlmProviderError` 时按它的码生成 `error`；抛其它错误时归为
   * `PROVIDER_ERROR`；信号中止或抛 `AbortError` 时生成 `aborted`。终止事件之后
   * provider 再发的事件一律丢弃。
   * @param request - 对话请求；进入 provider 前会被深拷贝并冻结。
   * @param options - 可选取消信号，原样转交给 provider。
   * @returns provider 的事件流，以恰好一条终止事件结束。
   */
  stream(request: ChatRequest, options?: { signal?: AbortSignal }): AsyncIterable<StreamEvent> {
    assertValidRequest(request)
    const frozen = freezeData(copyData(request))
    return this.forward(this.open(frozen.route), frozen, options?.signal)
  }

  /**
   * 转发一个图片已解析的请求。
   *
   * 只由请求组装层调用；公共入口 `stream()` 不接受内联图片。
   * @param request - 图片已解析的请求；进入 provider 前会被深拷贝并冻结。
   * @param options - 可选取消信号，原样转交给 provider。
   * @returns provider 的事件流，以恰好一条终止事件结束。
   */
  streamResolved(request: ResolvedChatRequest, options?: { signal?: AbortSignal }): AsyncIterable<StreamEvent> {
    assertValidRequest(request as unknown as ChatRequest, true)
    const frozen = freezeData(copyData(request))
    return this.forward(this.open(frozen.route), frozen as unknown as ChatRequest, options?.signal)
  }

  /**
   * 校验并聚合流，返回完整回复。
   *
   * 正文取全部 `text-delta` 的拼接，工具调用与结束原因取自终止事件；
   * 终止事件是 `error` 或 `aborted` 时抛 `LLM_PROVIDER_FAILED`，并在
   * `failure` 里带上终止事件的码与说明，上层不需要解析错误文本。
   * @param request - 对话请求；进入 provider 前会被深拷贝并冻结。
   * @param options - 可选取消信号，原样转交给 provider。
   * @returns 聚合后的回复。
   */
  async call(request: ChatRequest, options?: { signal?: AbortSignal }): Promise<ChatReply> {
    const parts: string[] = []
    const toolCalls: ToolCall[] = []
    let finishReason: FinishReason | undefined
    let usage: LlmUsage | undefined

    for await (const event of this.stream(request, options)) {
      if (event.type === 'text-delta') parts.push(event.text)
      else if (event.type === 'tool-call') {
        toolCalls.push({ callId: event.callId, name: event.name, arguments: event.arguments })
      } else if (event.type === 'image') {
        // 聚合回复只有文本与工具调用：图片不属于 ChatReply，需要图片的调用方
        // 必须消费 `stream()`，由 loop 把字节存成附件引用。
      } else if (event.type === 'done') {
        finishReason = event.finishReason
        usage = event.usage
      } else {
        const detail = event.type === 'aborted' ? 'aborted' : 'failed'
        throw new LlmError(
          'LLM_PROVIDER_FAILED',
          `provider "${request.route.provider}" ${detail}: ${event.message}`,
          { code: event.code, message: event.message },
        )
      }
    }

    // 转发层保证必然有终止事件，因此这里只是类型收窄的兜底。
    if (finishReason === undefined) {
      throw new LlmError('LLM_PROVIDER_FAILED', 'provider stream ended without a done event')
    }
    return {
      text: parts.join(''),
      toolCalls,
      finishReason,
      ...(usage === undefined ? {} : { usage }),
    }
  }

  /** 安装一条注册记录并绑定到当前 fiber；返回只摘自己的注销函数。 */
  private install(provider: ProviderId, registration: ProviderRegistration): () => void {
    const dispose = this.ctx.effect(() => {
      this.registrations.set(provider, registration)
      return () => {
        if (this.registrations.get(provider) === registration) this.registrations.delete(provider)
      }
    }, `llm.register(${provider})`)
    return () => {
      void dispose()
    }
  }

  /** 把一条注册记录读成对外的 provider 视图。 */
  private describe(provider: ProviderId): LlmProviderInfo {
    const registration = this.registrations.get(provider)
    if (registration === undefined) {
      throw new LlmError('LLM_NO_PROVIDER', `no llm provider registered for "${provider}"`)
    }
    const descriptor = registration.descriptor
    return Object.freeze({
      id: provider,
      ...(descriptor?.label === undefined ? {} : { label: descriptor.label }),
      ...(descriptor?.settingsKey === undefined ? {} : { settingsKey: descriptor.settingsKey }),
      ...(descriptor?.defaultBaseURL === undefined
        ? {}
        : { defaultBaseURL: descriptor.defaultBaseURL }),
      ...(descriptor?.baseURLEnv === undefined ? {} : { baseURLEnv: [...descriptor.baseURLEnv] }),
      ...(descriptor?.apiKeyEnv === undefined ? {} : { apiKeyEnv: [...descriptor.apiKeyEnv] }),
      models: registration.models,
      configured: registration.configError === undefined,
      ...(registration.configError === undefined ? {} : { error: registration.configError }),
    })
  }

  /** 按 route 找到构建器或工厂，构建本次调用的 provider。 */
  private open(route: ModelRoute): LlmProvider {
    const registration = this.registrations.get(route.provider)
    if (registration === undefined) {
      throw new LlmError('LLM_NO_PROVIDER', `no llm provider registered for "${route.provider}"`)
    }
    if (registration.configError !== undefined) {
      throw new LlmError(
        'LLM_PROVIDER_CONFIG',
        `provider "${route.provider}" is not configured: ${registration.configError}`,
      )
    }
    try {
      if (registration.builder !== undefined) {
        return registration.builder({ route, config: registration.config })
      }
      // register 路径一定有工厂，mountProvider 路径一定有构建器。
      return registration.factory!(route)
    } catch (error) {
      throw providerFailure(route, error)
    }
  }

  /**
   * 转发 provider 的事件流，并保证以恰好一条终止事件收尾。
   *
   * 终止事件原样透传后立即停止转发（provider 之后的产出被丢弃，生成器随之
   * 关闭）；provider 抛错时翻译成一条 `error`/`aborted`；provider 正常结束却没
   * 有终止事件时补一条合成的 `PROVIDER_ERROR`。
   */
  private async *forward(
    provider: LlmProvider,
    request: ChatRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<StreamEvent> {
    let terminated = false
    try {
      for await (const event of provider.stream(request, signal)) {
        yield event
        if (isTerminalEvent(event)) {
          terminated = true
          return
        }
      }
    } catch (error) {
      // 终止事件之后关闭 provider 生成器时抛的错同样丢弃，不能产生第二条终止事件。
      if (!terminated) yield failureEvent(request.route, error, signal)
      return
    }
    if (!terminated) yield MISSING_TERMINAL
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `LlmRegistry` service 提供的 provider 注册表。 */
    llm: LlmRegistry
  }
}

export default LlmRegistry
