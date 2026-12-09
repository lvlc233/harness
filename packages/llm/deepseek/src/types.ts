/**
 * DeepSeek provider 的配置词汇。
 *
 * provider 走 OpenAI 兼容的 `/chat/completions` 流式协议；这里只描述连接
 * 方式，不涉及模型语义。
 *
 * @module @new-harness/llm-deepseek/types
 */

/** 构造 DeepSeek provider 的选项。 */
export interface DeepSeekOptions {
  /** 直接给出的 API key；省略时按 {@link apiKeyEnv} 从环境变量读取。 */
  readonly apiKey?: string
  /** 读取 API key 的环境变量名；默认 `DEEPSEEK_API_KEY`。 */
  readonly apiKeyEnv?: string
  /** API base URL；默认 `https://api.deepseek.com`。 */
  readonly baseUrl?: string
  /** 注入 fetch 实现，测试用；默认使用全局 fetch。 */
  readonly fetch?: typeof fetch
  /** 额外请求头；用于 OpenCode Go 的 `x-opencode-session` 等网关要求。 */
  readonly headers?: Readonly<Record<string, string>>
}

/** 模型探测的选项：显式 key、可注入 fetch 与超时。 */
export interface DeepSeekModelProbeOptions {
  /** 直接给出的 API key；省略时按环境变量读取。 */
  readonly apiKey?: string
  /** 注入 fetch 实现，测试用；默认使用全局 fetch。 */
  readonly fetch?: typeof fetch
  /** 探测超时（毫秒）；默认 `10_000`。 */
  readonly timeoutMs?: number
}
