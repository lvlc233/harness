/**
 * provider 注册：按注入的工厂或内置供应商把 route 的 provider 注册进 llm registry。
 *
 * 只负责选择与重试包装，不创建 agent、不读会话。
 *
 * @module @new-harness/base/providers
 */

import type { Context } from 'cordis'
import type { ModelRoute, ProviderFactory } from '@new-harness/llm'
import { DeepSeekProvider } from '@new-harness/llm-deepseek'
import { createAnthropicProvider } from '@new-harness/llm-anthropic'
import { createOpenAICompatibleProvider } from '@new-harness/llm-openai'
import { retryFactory } from '@new-harness/llm-retry'

/** 注册 provider 需要的选项。 */
export interface ProviderOptions {
  /** 注入的 provider 工厂；提供时覆盖内置供应商。 */
  readonly llmFactory?: ProviderFactory
  /** DeepSeek API key。 */
  readonly apiKey?: string
  /** Anthropic API key。 */
  readonly anthropicApiKey?: string
  /** OpenAI 兼容端点。 */
  readonly openaiBaseUrl?: string
  /** OpenAI API key。 */
  readonly openaiApiKey?: string
  /** 首个流事件前的重试次数。 */
  readonly retries?: number
}

/**
 * 注册 provider。
 * @param ctx - harness context。
 * @param route - 当前 route。
 * @param options - 注入工厂、密钥与重试。
 */
export function registerProviders(ctx: Context, route: ModelRoute, options: ProviderOptions): void {
  const retries = options.retries ?? 0
  if (!Number.isInteger(retries) || retries < 0) throw new Error('retries must be a non-negative integer')
  const wrap = (factory: ProviderFactory): ProviderFactory => retries === 0
    ? factory
    : retryFactory(factory, { retries })
  if (options.llmFactory !== undefined) {
    ctx.llm.register(route.provider, wrap(options.llmFactory))
    return
  }
  ctx.llm.register('deepseek', wrap(() => new DeepSeekProvider({
    ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
  })))
  ctx.llm.register('anthropic', wrap(() => createAnthropicProvider({
    ...(options.anthropicApiKey === undefined ? {} : { apiKey: options.anthropicApiKey }),
  })))
  ctx.llm.register('openai', wrap(() => createOpenAICompatibleProvider({
    baseUrl: options.openaiBaseUrl ?? process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
    ...(options.openaiApiKey === undefined ? {} : { apiKey: options.openaiApiKey }),
    name: 'openai',
  })))
}
