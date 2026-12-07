/**
 * 通用 OpenAI 兼容 provider 的选项。
 *
 * @module @new-harness/llm-openai/types
 */

/** `OpenAICompatibleProvider` 的构造选项。 */
export interface OpenAICompatibleOptions {
  /** 显式 API key；缺省读环境变量。 */
  readonly apiKey?: string
  /** key 的环境变量名；默认 `OPENAI_API_KEY`。 */
  readonly apiKeyEnv?: string
  /** API 根地址，包含版本前缀；例如 `https://api.openai.com/v1`。 */
  readonly baseUrl: string
  /** 额外请求头。 */
  readonly headers?: Readonly<Record<string, string>>
  /** 错误信息里的 provider 名；默认 `openai-compatible`。 */
  readonly name?: string
  /**
   * 是否把 assistant 历史里的推理块作为 `reasoning_content` 回传。
   *
   * 思考模式要求把上一轮的推理正文原样带回，缺了就直接拒绝请求（DeepSeek 的
   * `deepseek-chat` + `reasoning_effort` 即如此）。多数 OpenAI 兼容端点不接受
   * 这个字段，所以默认关闭，由需要的 provider 显式打开。
   */
  readonly replayReasoning?: boolean
  /** 可注入的 fetch；测试用。 */
  readonly fetch?: typeof globalThis.fetch
}

/** 模型探测的选项：连接选项加超时。 */
export interface OpenAIModelProbeOptions extends OpenAICompatibleOptions {
  /** 探测超时（毫秒）；默认 `10_000`。 */
  readonly timeoutMs?: number
}
