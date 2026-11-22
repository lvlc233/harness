/**
 * LLM 层的领域词汇：provider 路由、对话消息、工具声明、流式事件、聚合回复与错误。
 *
 * 本模块只声明形状，不拥有任何行为；注册、校验与流式转发在 `index.ts`。
 * 这里没有任何 HTTP 细节，也没有某个厂商的字段：provider 自己解释 `model`，
 * 注册表只负责按 `route.provider` 找到它。
 *
 * @module @new-harness/llm/types
 */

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

/** 一条发给模型的对话消息。 */
export interface LlmMessage {
  /** 消息角色。 */
  readonly role: LlmRole
  /** 消息正文；`tool` 消息里是工具结果的文本。 */
  readonly content: string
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
  /** 输入侧 token 数。 */
  readonly inputTokens: number
  /** 输出侧 token 数。 */
  readonly outputTokens: number
}

/** 一次完整的模型调用请求。 */
export interface ChatRequest {
  /** 路由到哪个 provider 的哪个模型。 */
  readonly route: ModelRoute
  /** 对话消息；至少一条。 */
  readonly messages: readonly LlmMessage[]
  /** 可供模型调用的工具；省略表示纯文本调用。 */
  readonly tools?: readonly ToolSchema[]
  /** 输出 token 上限；给出时必须是正整数。 */
  readonly maxTokens?: number
  /** 采样温度；给出时必须在 [0,2] 内。 */
  readonly temperature?: number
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
 * provider 流式吐出的事件。
 *
 * 一次正常调用以一条 `done` 结束；`done` 之前的 `text-delta` 按到达顺序
 * 拼成回复正文，`tool-call` 按到达顺序收集。
 */
export type StreamEvent =
  | { readonly type: 'text-delta'; readonly text: string }
  | { readonly type: 'tool-call'; readonly callId: string; readonly name: string; readonly arguments: string }
  | { readonly type: 'done'; readonly finishReason: FinishReason; readonly usage?: LlmUsage }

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
 * provider 只负责把请求变成事件流；重试、路由、聚合都是调用方的事。
 */
export interface LlmProvider {
  /**
   * 发起一次流式调用。
   * @param request - 已校验、已冻结的请求；provider 不得依赖改写它。
   * @param signal - 可选的取消信号，原样来自调用方。
   * @returns 事件流，正常以一条 `done` 结束。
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

/** {@link LlmError} 携带的稳定错误码。 */
export type LlmErrorCode = 'LLM_NO_PROVIDER' | 'LLM_INVALID_REQUEST' | 'LLM_PROVIDER_FAILED'

/** LLM 层抛出的错误都带有稳定的 {@link LlmErrorCode}。 */
export class LlmError extends Error {
  /** 引发该错误的机器可读原因。 */
  readonly code: LlmErrorCode

  /**
   * @param code - 引发该错误的机器可读原因。
   * @param message - 人类可读的说明。
   */
  constructor(code: LlmErrorCode, message: string) {
    super(message)
    this.name = 'LlmError'
    this.code = code
  }
}
