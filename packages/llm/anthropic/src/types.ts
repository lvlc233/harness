/**
 * Anthropic provider 的选项。
 *
 * @module @new-harness/llm-anthropic/types
 */

/** `AnthropicProvider` 的构造选项。 */
export interface AnthropicOptions {
  /** 显式 API key；缺省读环境变量。 */
  readonly apiKey?: string
  /** key 的环境变量名；默认 `ANTHROPIC_API_KEY`。 */
  readonly apiKeyEnv?: string
  /** API 根地址；默认 `https://api.anthropic.com`。 */
  readonly baseUrl?: string
  /** `anthropic-version` 头；默认 `2023-06-01`。 */
  readonly version?: string
  /** 额外请求头；网关要求的自定义头，调用与模型发现都带上。 */
  readonly headers?: Readonly<Record<string, string>>
  /** 可注入的 fetch；测试用。 */
  readonly fetch?: typeof globalThis.fetch
}

/** 模型探测的选项：连接选项加超时。 */
export interface AnthropicModelProbeOptions extends AnthropicOptions {
  /** 探测超时（毫秒）；默认 `10_000`。 */
  readonly timeoutMs?: number
}
