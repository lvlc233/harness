/**
 * LLM 层的领域词汇：provider 路由、对话消息、工具声明、流式事件、聚合回复与错误。
 *
 * 本模块只声明形状，不拥有任何行为；注册、校验与流式转发在 `index.ts`。
 * 这里没有任何 HTTP 细节，也没有某个厂商的字段：provider 自己解释 `model`，
 * 注册表只负责按 `route.provider` 找到它。
 *
 * @module @new-harness/llm/types
 */

import type { FileAttachmentRef, ImageAttachmentRef } from '@new-harness/attachment'

/** provider 身份：由注册方选定的稳定字符串，例如 `'openai'`。 */
export type ProviderId = string

/**
 * 一次调用落到哪个 provider 的哪个模型。
 *
 * 注册表只用 `provider` 选工厂；`model` 原样交给工厂，
 * 因此同一 provider 下的模型切换不需要重新注册。
 */
export interface ModelRoute {
  /** 已注册的 provider 身份。 */
  readonly provider: ProviderId
  /** 该 provider 理解的模型名；注册表不校验、不解释。 */
  readonly model: string
}

/** 模型消息的角色。 */
// [need review]
export type LlmRole = 'system' | 'user' | 'assistant' | 'tool'

/** 一段可见文本。 */
export interface TextBlock {
  /** 块类型判别字段。 */
  readonly type: 'text'
  /** 文本正文。 */
  readonly text: string
}

/** 一张只带附件引用的图片块：字节在 `ctx.attachments` 里，消息与日志只留引用。 */
export interface AttachmentImageBlock {
  /** 块类型判别字段。 */
  readonly type: 'image'
  /** 不可变图片字节的引用。 */
  readonly attachment: ImageAttachmentRef
}

/** 一条消息里的图片块：只接受附件引用。 */
export type ImageBlock = AttachmentImageBlock

/**
 * 组装层解析后交给适配器的图片块：字节已内联。
 *
 * 这是 provider 边界类型，不是调用方输入；公共请求只接受附件引用。
 */
export interface ResolvedImageBlock {
  /** 块类型判别字段。 */
  readonly type: 'image'
  /** 图片 MIME 类型，例如 `'image/png'`。 */
  readonly mediaType: string
  /** base64 编码的图片字节；不带 `data:` 前缀。 */
  readonly data: string
}

/**
 * 一份非图片文件块：只带附件引用，字节留在 `ctx.attachments` 里。
 *
 * 请求组装层不解析文件字节，也不把它换成图片式的 data URL：`buildRequest()`
 * 与适配器都把它映射成确定性文本占位 `[file <name|id> at <path>]`。
 */
export interface FileBlock {
  /** 块类型判别字段。 */
  readonly type: 'file'
  /** 不可变文件字节的引用。 */
  readonly attachment: FileAttachmentRef
}

/**
 * 一段模型推理内容（Anthropic thinking / OpenAI reasoning_content）。
 *
 * 只属于 assistant 历史：它记录模型在回复前给出的推理，不是给用户的正文。
 * `signature` 是 provider 为回放签发的凭据（Anthropic 的 signature）；没有它
 * 的块不能回传给要求签名的协议。
 */
export interface ReasoningBlock {
  /** 块类型判别字段。 */
  readonly type: 'reasoning'
  /** 推理正文。 */
  readonly text: string
  /** provider 签发的回放凭据；没有时省略。 */
  readonly signature?: string
}

/** 一条消息里的内容块：文本、推理、图片与文件。 */
export type ContentBlock = TextBlock | ReasoningBlock | ImageBlock | FileBlock

/**
 * 解析后的内容块：user 图片已内联；tool/assistant 图片仍可带引用交给适配器映射占位。
 *
 * 推理块只出现在 assistant 历史里，与图片解析无关。
 */
export type ResolvedContentBlock =
  | TextBlock
  | ReasoningBlock
  | ResolvedImageBlock
  | AttachmentImageBlock
  | FileBlock

/**
 * 消息正文：纯文本字符串，或内容块数组。
 *
 * 纯文本仍可以写成字符串，适配器因此保持原来的 wire 形状、不改变已有请求
 * 字节；带图片时必须写成块数组。写入块数组时至少要有一块。
 */
export type LlmContent = string | readonly ContentBlock[]

/** 一条发给模型的对话消息。 */
export interface LlmMessage<C = LlmContent> {
  /** 消息角色。 */
  readonly role: LlmRole
  /** 消息正文；`tool` 消息里是工具结果的文本。 */
  readonly content: C
  /** role='tool' 时必填：对应的调用 id。 */
  readonly toolCallId?: string
  /** role='tool' 时可选：工具名。 */
  readonly name?: string
  /**
   * role='assistant' 时可带：模型在这条消息里请求的工具调用。
   *
   * 回放历史时必须原样带回，否则下一轮模型看不到自己上一步要调什么。
   */
  readonly toolCalls?: readonly ToolCall[]
}

/** provider 边界的消息：图片已由组装层解析成内联字节。 */
export type ResolvedLlmMessage = LlmMessage<string | readonly ResolvedContentBlock[]>

/** 暴露给模型的工具声明。 */
export interface ToolSchema {
  /** 工具名；模型回传的 tool-call 用它对应。 */
  readonly name: string
  /** 给模型看的用途说明。 */
  readonly description: string
  /** JSON Schema 形状的参数声明；注册表原样透传，不解释其内容。 */
  readonly parameters: Record<string, unknown>
}

/** 一次调用消耗的 token 计量。 */
export interface LlmUsage {
  /** 输入侧总 token 数（包含缓存读与缓存写）。 */
  readonly inputTokens: number
  /** 输出侧 token 数。 */
  readonly outputTokens: number
  /**
   * 输入中从缓存读取的 token 数；已包含在 `inputTokens` 内。
   * 只有 provider 回执带回缓存计量时才出现，缺失不按 0 猜。
   */
  readonly cacheReadTokens?: number
  /**
   * 输入中写入缓存的 token 数；已包含在 `inputTokens` 内。
   * 只有 provider 回执带回缓存计量时才出现，缺失不按 0 猜。
   */
  readonly cacheWriteTokens?: number
}

/** 一次完整的模型调用请求。 */
export interface ChatRequest {
  /** 路由到哪个 provider 的哪个模型。 */
  readonly route: ModelRoute
  /** 对话消息；至少一条。 */
  readonly messages: readonly LlmMessage[]
  /** 可供模型调用的工具；省略表示纯文本调用。 */
  readonly tools?: readonly ToolSchema[]
  /**
   * 强制调用的工具名；省略表示由模型自行决定。
   *
   * 给出时必须是 `tools` 里存在的名字。它不是“建议”——协议层用强制选择表达，
   * 模型没有“不调”这个选项。需要一次结构化答复又不想依赖自由文本解析时用它。
   */
  readonly toolChoice?: { readonly name: string }
  /** 输出 token 上限；给出时必须是正整数。 */
  readonly maxTokens?: number
  /** 采样温度；给出时必须在 [0,2] 内。 */
  readonly temperature?: number
  /**
   * 推理力度；给出时必须是非空字符串，原样交给 provider 解释。
   *
   * 这里不枚举、不猜默认值：哪些力度可用由 provider 或它的模型目录声明。
   */
  readonly reasoningEffort?: string
  /**
   * 停止序列；给出时必须是非空数组且每个元素非空，原样交给 provider 解释。
   *
   * 注册表不裁剪、不排序、不合并重复项：命中即停的语义属于 provider。
   */
  readonly stop?: readonly string[]
}

/** provider 边界的完整请求：图片已解析，调用方不得直接构造。 */
export interface ResolvedChatRequest extends Omit<ChatRequest, 'messages'> {  /** 对话消息；图片已由组装层解析成内联字节。 */
  readonly messages: readonly ResolvedLlmMessage[]
}

/** 模型结束输出的原因。 */
// [need review]
export type FinishReason = 'stop' | 'tool-calls' | 'length'

/** 模型请求调用的一次工具。 */
export interface ToolCall {
  /** 调用 id；tool 消息用它把结果送回。 */
  readonly callId: string
  /** 要调用的工具名。 */
  readonly name: string
  /** 工具参数的 JSON 文本；注册表不解析它。 */
  readonly arguments: string
}

/**
 * 一次调用失败的稳定原因。
 *
 * 取值由适配器按协议细节分类，调用方只认这几个码，不解析错误文本；
 * `'ABORTED'` 只出现在取消终止里，不算 provider 失败。
 */
export type LlmFailureCode =
  | 'MISSING_CREDENTIAL'
  | 'AUTH'
  | 'RATE_LIMIT'
  | 'CONTEXT_WINDOW'
  | 'INVALID_REQUEST'
  | 'PROVIDER_ERROR'
  | 'ABORTED'

/** 适配器可以主动抛出的失败原因：取消由调用方的信号决定，不在此列。 */
export type LlmProviderFailureCode = Exclude<LlmFailureCode, 'ABORTED'>

/**
 * provider 流式吐出的事件。
 *
 * 每次调用必然以且仅以一个终止事件结束：成功是 `done`，失败是 `error`，
 * 取消是 `aborted`。终止事件之前的 `text-delta` 按到达顺序拼成回复正文，
 * `tool-call` 按到达顺序收集；推理内容作为完整块挂在 `done.reasoning` 上。
 * 终止事件之后的事件一律不算数。
 */
export type StreamEvent =
  | { readonly type: 'text-delta'; readonly text: string }
  | { readonly type: 'tool-call'; readonly callId: string; readonly name: string; readonly arguments: string }
  | {
    /**
     * provider 在回复流里带回的一张图片。
     *
     * 字节是标准 base64（不带 `data:` 前缀）；`@new-harness/loop` 把它存进
     * `ctx.attachments` 再写成 `assistant/message.blocks` 里的引用。`call()`
     * 的聚合回复只有文本与工具调用，不保留图片，所以需要图片时必须消费流。
     */
    readonly type: 'image'
    /** 图片 MIME 类型，例如 `image/png`。 */
    readonly mediaType: string
    /** 标准 base64 字节；不带 `data:` 前缀。 */
    readonly data: string
  }
  | {
    readonly type: 'done'
    readonly finishReason: FinishReason
    readonly usage?: LlmUsage
    /**
     * provider 在本次回复里带回的完整推理块，按到达顺序；没有推理内容时省略。
     *
     * 推理块自带可选 signature，`@new-harness/loop` 消费流时把它写进
     * `assistant/message.blocks`，下一轮请求再从 assistant 历史回放。`call()`
     * 的聚合回复不含推理内容，忽略这个字段。
     */
    readonly reasoning?: readonly ReasoningBlock[]
  }
  | {
    readonly type: 'error'
    readonly code: LlmProviderFailureCode
    readonly message: string
    readonly usage?: LlmUsage
  }
  | { readonly type: 'aborted'; readonly code: 'ABORTED'; readonly message: string; readonly usage?: LlmUsage }

/**
 * 一次逻辑调用里的 provider 尝试结果。
 *
 * 每次真实 provider 调用产生一条报告，成功也算；`attempt` 从 1 开始，
 * 跨 fallback 链连续编号。调用方用它做日志、计量与重试观测，注册表不保存
 * 报告。
 */
export interface LlmAttemptReport {
  /** 本次尝试在整条调用链里的序号；从 1 开始，连续递增。 */
  readonly attempt: number
  /** 本次尝试真正调用的 provider 身份。 */
  readonly provider: ProviderId
  /** 本次尝试使用的模型名。 */
  readonly model: string
  /** 本次尝试的结局。 */
  readonly outcome: 'completed' | 'failed' | 'cancelled'
  /** 失败或取消时的分类信息；成功时省略。 */
  readonly error?: { readonly code: LlmFailureCode; readonly message: string }
  /** provider 在终止事件里给出的计量；没有时省略。 */
  readonly usage?: LlmUsage
  /**
   * 本次尝试开始到第一个非终止事件的毫秒数（整数）。
   *
   * 这个 attempt 全程没有产出非终止事件时省略：只报 {@link durationMs}。
   */
  readonly firstTokenMs?: number
  /** 本次尝试开始到终止事件的毫秒数（整数）；构建 provider 就失败的 attempt 不产报告。 */
  readonly durationMs?: number
}

/**
 * 一次调用的控制选项。
 *
 * `signal` 取消整次逻辑调用（包括排队、退避等待与 provider 调用）；
 * `onAttempt` 在每次尝试结束时收到报告，调用方等它完成；它抛出的异常会让这次
 * 逻辑调用失败——调用方用它写已提交事件，写不进去就是失败，不能被吞掉。
 */
export interface LlmCallOptions {
  /** 取消信号；已中止时不再发起新的尝试。 */
  readonly signal?: AbortSignal
  /**
   * 每次尝试结束时的报告回调。
   *
   * 调用方等它完成；它抛出的异常让这次逻辑调用失败。
   * @param report - 本次尝试的结局与计量。
   */
  readonly onAttempt?: (report: LlmAttemptReport) => void | Promise<void>
}

/** 把一条流聚合出来的完整回复。 */
export interface ChatReply {
  /** 所有 `text-delta` 按顺序拼接的正文。 */
  readonly text: string
  /** 本次调用请求的工具，按流中出现顺序。 */
  readonly toolCalls: readonly ToolCall[]
  /** `done` 事件声明的结束原因。 */
  readonly finishReason: FinishReason
  /** `done` 事件携带的计量；provider 没给时省略。 */
  readonly usage?: LlmUsage
}

/**
 * 一个已注册模型的流式入口。
 *
 * provider 只负责把请求变成事件流；重试、fallback、限流与聚合都由注册表的
 * 策略引擎执行，provider 不需要知道这些概念。
 */
export interface LlmProvider {
  /**
   * 发起一次流式调用。
   *
   * provider 应当以一条终止事件（`done`/`error`/`aborted`）收尾；注册表在
   * 转发层补齐缺失的终止事件，因此调用方看到的流一定以恰好一条终止事件结束。
   * @param request - 已校验、已冻结的请求；provider 不得依赖改写它。
   * @param signal - 可选的取消信号，原样来自调用方。
   * @returns 事件流，必然以一条终止事件结束。
   */
  stream(request: ChatRequest, signal?: AbortSignal): AsyncIterable<StreamEvent>
}

/**
 * 为一个 route 创建 provider 的工厂。
 *
 * 工厂在每次 `stream()`/`call()` 时调用一次，因此它可以按 `route.model`
 * 连接不同后端，也可以把连接状态关在自己的闭包里。
 */
export type ProviderFactory = (route: ModelRoute) => LlmProvider

/** 模型接受的输入模态。 */
export type LlmInputModality = 'text' | 'image'

/**
 * 追加系统提示词时采用的位置策略。
 *
 * 只有两个取值；具体放在历史里还是开头，由 provider 按自己的协议解释。
 */
export type LlmSystemPromptUpdate = 'in-history' | 'leading'

/** 模型支持的一档推理力度。 */
export interface LlmReasoningEffort {
  /** provider 认识的力度标识，例如 `'high'`；原样透传。 */
  readonly id: string
  /** 给用户看的名称；省略时界面可退回显示 `id`。 */
  readonly label?: string
}

/**
 * 一个模型的元数据。
 *
 * 来源有两处：`refreshModels()` 从端点发现并缓存的目录项，以及适配器在
 * `resolveModel` 钩子里给出的调用能力。所有字段都由声明方给出，注册表只做
 * 结构校验，不补数值、不猜默认；没有声明的东西就是未知，不在调用时替
 * provider 判断。
 */
export interface LlmModelInfo {
  /** provider 理解的模型名，与 `route.model` 对应。 */
  readonly id: string
  /** 给用户看的名称；省略时可退回显示 `id`。 */
  readonly label?: string
  /** 上下文窗口；给出时必须是正整数。 */
  readonly contextWindow?: number
  /** 单次输出上限；给出时必须是正整数。 */
  readonly maxOutputTokens?: number
  /** 可用推理力度；同一模型内 `id` 不得重复。 */
  readonly reasoningEfforts?: readonly LlmReasoningEffort[]
  /** 接受的输入模态；只允许 `'text'` 与 `'image'`。 */
  readonly inputModalities?: readonly LlmInputModality[]
  /**
   * 端点声明的输入价格，单位是「每百万 token」；币种与计价口径由端点自己说了算，
   * 注册表只搬运数字。0 表示端点声明这项免费。
   */
  readonly priceIn?: number
  /** 端点声明的输出价格，口径同 {@link LlmModelInfo.priceIn}。 */
  readonly priceOut?: number
  /** 追加系统提示词的位置策略。 */
  readonly systemPromptUpdate?: LlmSystemPromptUpdate
}

/**
 * 端点探测输入里的路由：只有 provider 身份。
 *
 * 探测问的是「这个端点提供哪些模型」，不针对某个具体模型，因此没有 `model`。
 */
export interface LlmProbeRoute {
  /** 已注册的 provider 身份。 */
  readonly provider: ProviderId
}

/** 一次端点探测的输入：provider 身份与当前生效的配置。 */
export interface LlmModelProbeInput {
  /** 探测目标 provider 的路由（只有 provider）。 */
  readonly route: LlmProbeRoute
  /** 当前生效的配置；未配置时是空对象。 */
  readonly config: LlmProviderConfig
}

/**
 * 探测一个 provider 端点实际提供的模型。
 *
 * 实现由适配器给出，成功时返回模型元数据列表（可以只含 `id`）；
 * 失败时抛 {@link LlmProviderError} 让失败码可分类。注册表只做结构校验，
 * 不写死任何模型清单。
 */
export type LlmModelProbe = (input: LlmModelProbeInput) => Promise<readonly LlmModelInfo[]>

/** 一次精确模型能力查询的输入：要解析的模型名与当前生效的配置。 */
export interface LlmModelResolveInput {
  /** 要解析的模型名，与 `route.model` 相同。 */
  readonly model: string
  /** 当前生效的 provider 配置；未配置时是空对象，适配器可据此读取模型覆盖。 */
  readonly config: LlmProviderConfig
  /**
   * 本次调用的取消信号。
   *
   * 适配器做网络查询（listing/探测）时必须监听它：调用方取消或超时后不再
   * 继续等待，也不应把迟到的结果当作能力。同步返回能力的实现可以直接忽略。
   */
  readonly signal?: AbortSignal
}

/**
 * 向适配器现场索取某个精确模型的调用能力。
 *
 * 与 {@link LlmModelProbe} 同形：由适配器实现，注册表只消费返回值。返回该
 * 模型的精确能力（`maxOutputTokens`、`reasoningEfforts`、`inputModalities`
 * 等）；模型不在适配器掌握的目录里时返回 undefined，调用面就按「模型未列出」
 * 处理。适配器可以读自己的本地目录，也可以换成端点 listing/真实探测，注册表
 * 不关心来源。
 */
export type LlmModelResolver = (
  input: LlmModelResolveInput,
) => Promise<LlmModelInfo | undefined>

/**
 * provider 的静态描述：身份、环境变量名与能力/发现钩子。
 *
 * 描述里不含任何密钥，只放环境变量名；它由提供方的插件在挂载时给出。
 * 描述里也没有模型清单：目录只有一个来源——`refreshModels()` 向端点发现后
 * 缓存在注册表里。{@link LlmProviderDescriptor.resolveModel} 是另一条路径，
 * 只服务调用面。
 */
export interface LlmProviderDescriptor {
  /** provider 身份；与 `route.provider` 对应。 */
  readonly id: ProviderId
  /** 给用户看的名称；省略时可退回显示 `id`。 */
  readonly label?: string
  /** 设置界面里该 provider 的配置键；只是名字，不指向具体存储。 */
  readonly settingsKey?: string
  /** 默认 baseURL；调用方未覆盖时展示用。 */
  readonly defaultBaseURL?: string
  /** 可提供 baseURL 的环境变量名，按顺序尝试；这里只有名字。 */
  readonly baseURLEnv?: readonly string[]
  /** 可提供 API key 的环境变量名，按顺序尝试；这里只有名字。 */
  readonly apiKeyEnv?: readonly string[]
  /**
   * 可选的调用能力钩子：给出某个精确模型时返回它的能力。
   *
   * `prepareCall()` 优先 await 它来决定 `maxTokens` 上限与 `reasoningEfforts`
   * 校验；省略它或它返回 undefined 时，该模型按「未列出」处理，不做模型级校验。
   * 它不读发现缓存：这两条路径互不依赖。
   */
  readonly resolveModel?: LlmModelResolver
  /**
   * 可选的端点探测：向端点问它实际提供哪些模型。
   *
   * 省略该字段表示这个 provider 不支持发现，注册表的 `refreshModels()`
   * 会以 `LLM_DISCOVERY_UNSUPPORTED` 拒绝。
   */
  readonly probeModels?: LlmModelProbe
}

/**
 * 一个 provider 目标内的重试策略。
 *
 * `attempts` 是这个目标最多发起的尝试次数，含首次；只有 `RATE_LIMIT` 与
 * `PROVIDER_ERROR` 会重试，且已经向调用方产出过事件的尝试不再重试。
 */
export interface LlmRetryPolicy {
  /** 这个目标最多尝试几次（含首次）；必须是正整数。 */
  readonly attempts: number
  /** 首次退避毫秒，之后按 2 的幂增长；省略时使用默认 250。 */
  readonly baseDelayMs?: number
  /** 单次退避上限毫秒；省略时不设上限。 */
  readonly maxDelayMs?: number
}

/** 一个 fallback 目标：主 provider 失败后改调谁、用哪个模型。 */
export interface LlmFallbackTarget {
  /** 目标 provider 身份；未注册时该链位按失败处理，继续下一个目标。 */
  readonly provider: ProviderId
  /** 目标模型名；省略时沿用请求里的 `route.model`。 */
  readonly model?: string
}

/**
 * provider 级限流策略。
 *
 * 配额按 provider 记账、跨调用共享，按每次真实 attempt 取用（不是按一次
 * 逻辑调用）。超限的 attempt 排队等待，不拒绝；排队可被调用方的信号取消。
 */
export interface LlmLimitPolicy {
  /** 同时进行中的 attempt 上限；正整数。 */
  readonly concurrency?: number
  /** 60 秒滑动窗口内允许开始的 attempt 数上限；正整数。 */
  readonly requestsPerMinute?: number
}

/**
 * 一个 provider 的失败策略：重试、fallback 与限流。
 *
 * 记在 provider 配置里，因此 `configure()` 换配置时一并生效。fallback 链只由
 * 请求命中的主 provider 声明；每个链位用自己的重试与限流配置。
 */
export interface LlmProviderPolicy {
  /** 同一目标内的重试策略；省略时只尝试一次。 */
  readonly retry?: LlmRetryPolicy
  /** 主 provider 失败后依次尝试的目标；省略时不切换。 */
  readonly fallback?: readonly LlmFallbackTarget[]
  /** 该 provider 的限流配额；省略时不限流。 */
  readonly limits?: LlmLimitPolicy
}

/**
 * 调用方可覆盖的 provider 配置：端点、密钥、额外请求头与生成参数默认值；不含模型清单。
 *
 * `apiKey` 与 `apiKeyEnv` 互斥：前者是密钥本身（宿主从 `<home>/llm.json` 读出
 * 后注入），后者只是环境变量名。适配器解析顺序是显式构造选项、`config.apiKey`、
 * `apiKeyEnv` 指向的环境变量；`apiKey` 只活在进程内存里，不进日志、会话或错误文本。
 */
export interface LlmProviderConfig {
  /** 覆盖 baseURL；给出时必须以 `http://` 或 `https://` 开头。 */
  readonly baseURL?: string
  /**
   * API key 本身；给出时必须是非空字符串，且不与 {@link apiKeyEnv} 同时出现。
   *
   * 它是配置面存下来的凭据，不是环境变量名：适配器直接用它，不再去读环境。
   */
  readonly apiKey?: string
  /** 覆盖 API key 的环境变量名；给出时必须是非空字符串，且不与 {@link apiKey} 同时出现。 */
  readonly apiKeyEnv?: string
  /**
   * 额外请求头，原样加到发往该 provider 的每个请求上（含模型发现）。
   *
   * 名字与值都必须是非空字符串；这里不做环境变量展开，值就是最终发送的文本。
   * 适配器把它并进请求头，`authorization` / `x-api-key` 等凭据头由适配器自己设置。
   */
  readonly headers?: Readonly<Record<string, string>>
  /**
   * 该 provider 的默认推理力度；请求未显式给出时由 `prepareCall()` 采用。
   *
   * 给出时必须是非空字符串；是否可用仍由适配器返回的模型能力校验。
   */
  readonly reasoningEffort?: string
  /**
   * 该 provider 的默认输出 token 上限；请求未显式给出时由 `prepareCall()` 采用。
   *
   * 给出时必须是正整数；模型的 `maxOutputTokens` 仍是硬上限。
   */
  readonly maxTokens?: number
  /**
   * 该 provider 的默认采样温度；请求未显式给出时由 `prepareCall()` 采用。
   *
   * 给出时必须在 [0,2] 内。
   */
  readonly temperature?: number
  /**
   * 该 provider 的失败策略：重试、fallback 与限流。
   *
   * 非法策略按配置失败处理：provider 记为不可用，`error` 点名字段，不抛错。
   */
  readonly policy?: LlmProviderPolicy
}

/** `listProviders()` 返回的 provider 视图：描述、发现缓存与配置状态。 */
export interface LlmProviderInfo {
  /** provider 身份。 */
  readonly id: ProviderId
  /** 给用户看的名称。 */
  readonly label?: string
  /** 设置界面里的配置键。 */
  readonly settingsKey?: string
  /** 默认 baseURL。 */
  readonly defaultBaseURL?: string
  /** 可提供 baseURL 的环境变量名。 */
  readonly baseURLEnv?: string[]
  /** 可提供 API key 的环境变量名。 */
  readonly apiKeyEnv?: string[]
  /** 最近一次成功发现并缓存的模型目录；没有成功刷新过时为空数组。 */
  readonly models: readonly LlmModelInfo[]
  /** 当前是否可用；配置校验失败时为 false。 */
  readonly configured: boolean
  /** 配置失败的原因；可用时省略。 */
  readonly error?: string
  /**
   * 最近一次发现失败的原因；那次失败之前的成功列表仍保留在 `models` 里。
   *
   * 没有失败过、或失败后重新刷新成功时省略。
   */
  readonly catalogError?: string
  /** 当前生效的失败策略；没有配置策略时省略。 */
  readonly policy?: LlmProviderPolicy
}

/** 一次调用可调的控制参数；由 `prepareCall()` 按 provider 默认值与适配器返回的模型能力校验。 */
export interface LlmCallControls {
  /** 推理力度；给出时必须非空，且命中模型声明的可用力度。 */
  readonly reasoningEffort?: string
  /** 输出 token 上限；给出时必须是正整数。 */
  readonly maxTokens?: number
  /** 采样温度；给出时必须在 [0,2] 内。 */
  readonly temperature?: number
  /** 停止序列；给出时必须是非空数组，且每个元素非空。 */
  readonly stop?: readonly string[]
}

/**
 * `prepareCall()` 组装出的调用参数。
 *
 * `model` 只在适配器为这个 route 解析出精确能力时给出；其余字段是校验、
 * 物化后的结果，可以直接和 `ChatRequest` 合并使用。控制参数的取值顺序是：
 * 显式 controls > provider 配置默认值 > 模型能力里的默认值；`stop` 只有显式
 * controls 一层，provider 配置不提供停止序列默认值。
 */
export interface LlmPreparedCall {
  /** 本次要调用的 route。 */
  readonly route: ModelRoute
  /** 适配器解析出的模型能力；没有钩子、未命中或钩子返回 undefined 时省略。 */
  readonly model?: LlmModelInfo
  /** 校验通过的推理力度。 */
  readonly reasoningEffort?: string
  /** 校验通过或按模型上限物化后的输出 token 上限。 */
  readonly maxTokens?: number
  /** 校验通过的采样温度。 */
  readonly temperature?: number
  /** 校验通过的停止序列副本；只来自显式 controls。 */
  readonly stop?: readonly string[]
}

/** `mountProvider()` 的构建器在每次构建 provider 时收到的输入。 */
export interface LlmProviderCreateInput {
  /** 本次调用的 route，来自已冻结的请求。 */
  readonly route: ModelRoute
  /** 当前生效的 provider 配置；未配置时是空对象。 */
  readonly config: LlmProviderConfig
}

/**
 * 由静态描述挂载 provider 时使用的构建器。
 *
 * 与 `ProviderFactory` 一样每次调用构建一个 provider，区别是它还能看到
 * 当前生效的配置（baseURL、密钥环境变量名、模型目录覆盖）。
 * @param input - 本次调用的 route 与当前配置。
 * @returns 为这次调用服务的 provider。
 */
export type LlmProviderBuilder = (input: LlmProviderCreateInput) => LlmProvider

/** {@link LlmError} 携带的稳定错误码。 */
export type LlmErrorCode =
  | 'LLM_NO_PROVIDER'
  | 'LLM_INVALID_REQUEST'
  | 'LLM_PROVIDER_FAILED'
  | 'LLM_INVALID_CALL_CONFIG'
  | 'LLM_PROVIDER_CONFIG'
  | 'LLM_DISCOVERY_UNSUPPORTED'

/**
 * 适配器抛出的可分类失败。
 *
 * 适配器不再用裸 `Error` 表示协议失败：缺 key、鉴权、限流、上下文超限、
 * 请求非法与端点错误各有一个稳定码，注册表据此生成 `error` 终止事件，
 * 上层不需要解析错误文本。
 */
export class LlmProviderError extends Error {
  /** 这次失败的稳定原因。 */
  readonly code: LlmProviderFailureCode

  /**
   * 限流失败时端点要求的等待毫秒（例如 429 的 `Retry-After`）。
   *
   * 只在 `code` 是 `RATE_LIMIT` 时有意义；注册表重试时取它与指数退避的较大值。
   */
  readonly retryAfterMs?: number

  /**
   * @param code - 这次失败的稳定原因。
   * @param message - 人类可读的说明；注册表原样放进 `error` 终止事件。
   * @param retryAfterMs - 可选的端点要求的等待毫秒，只在 `RATE_LIMIT` 时参与重试退避。
   */
  constructor(code: LlmProviderFailureCode, message: string, retryAfterMs?: number) {
    super(message)
    this.name = 'LlmProviderError'
    this.code = code
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs
  }
}

/** LLM 层抛出的错误都带有稳定的 {@link LlmErrorCode}。 */
export class LlmError extends Error {
  /** 引发该错误的机器可读原因。 */
  readonly code: LlmErrorCode
  /**
   * 可选的失败详情：当错误源自一次终止事件时，给出该事件的码与说明。
   *
   * 上层据此分支，不必再解析 `message`。
   */
  readonly failure?: { readonly code: LlmFailureCode; readonly message: string }

  /**
   * @param code - 引发该错误的机器可读原因。
   * @param message - 人类可读的说明。
   * @param failure - 可选的失败详情，来自产生该错误的终止事件。
   */
  constructor(code: LlmErrorCode, message: string, failure?: { code: LlmFailureCode; message: string }) {
    super(message)
    this.name = 'LlmError'
    this.code = code
    if (failure !== undefined) {
      this.failure = Object.freeze({ code: failure.code, message: failure.message })
    }
  }
}
