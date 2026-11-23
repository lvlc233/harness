/**
 * DeepSeek provider：通用 OpenAI 兼容实现的一个预设。
 *
 * 协议细节在 `@new-harness/llm-openai`；这里只固定 base URL、key 环境变量
 * 与错误信息里的 provider 名。
 *
 * @module @new-harness/llm-deepseek
 */

import { OpenAICompatibleProvider } from '@new-harness/llm-openai'
import type { DeepSeekOptions } from './types.ts'

export * from './types.ts'

/** DeepSeek 的流式 provider。 */
export class DeepSeekProvider extends OpenAICompatibleProvider {
  /**
   * @param options - key 来源、base URL 与可注入的 fetch。
   */
  constructor(options: DeepSeekOptions = {}) {
    super({
      ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
      apiKeyEnv: options.apiKeyEnv ?? 'DEEPSEEK_API_KEY',
      baseUrl: options.baseUrl ?? 'https://api.deepseek.com',
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      name: 'deepseek',
    })
  }
}

/**
 * 便捷构造一个 DeepSeek provider。
 * @param options - key 来源、base URL 与可注入的 fetch。
 * @returns 新的 provider 实例。
 */
export function createDeepSeekProvider(options: DeepSeekOptions = {}): DeepSeekProvider {
  return new DeepSeekProvider(options)
}
