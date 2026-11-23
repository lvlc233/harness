/**
 * Tavily 搜索后端：把 Tavily 的 HTTP 结果映射成 `WebSearch`。
 *
 * 不依赖 SDK；key 默认读 `TAVILY_API_KEY`。创建时不校验 key，第一次调用
 * 才失败，方便宿主在 shell 启动阶段判断是否配置了搜索。
 *
 * @module @new-harness/search-tavily
 */

import type { WebSearch, WebSearchResult } from '@new-harness/tool-web'

/** `createTavilySearch()` 的选项。 */
export interface TavilySearchOptions {
  /** API key；缺省读 `TAVILY_API_KEY`。 */
  readonly apiKey?: string
  /** API 根地址；默认 `https://api.tavily.com`。 */
  readonly baseUrl?: string
  /** 可注入的 fetch；测试用。 */
  readonly fetch?: typeof globalThis.fetch
  /** 请求超时；默认 20 秒。 */
  readonly timeoutMs?: number
}

/** 默认 API 根地址。 */
const DEFAULT_BASE_URL = 'https://api.tavily.com'

/** 默认超时。 */
const DEFAULT_TIMEOUT_MS = 20_000

/**
 * 创建 Tavily 搜索后端。
 * @param options - key、地址、fetch 与超时。
 * @returns `WebSearch` 函数。
 */
export function createTavilySearch(options: TavilySearchOptions = {}): WebSearch {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  const doFetch = options.fetch ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return async (query: string, limit: number): Promise<readonly WebSearchResult[]> => {
    const apiKey = options.apiKey ?? process.env.TAVILY_API_KEY
    if (apiKey === undefined || apiKey.length === 0) {
      throw new Error('TAVILY_API_KEY is not set')
    }
    const response = await doFetch(`${baseUrl}/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        api_key: apiKey,
        query,
        max_results: limit,
        search_depth: 'basic',
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      throw new Error(`tavily search failed: HTTP ${response.status} ${body.slice(0, 200)}`)
    }
    const payload = await response.json() as {
      results?: Array<{ title?: unknown; url?: unknown; content?: unknown }>
    }
    const results = Array.isArray(payload.results) ? payload.results : []
    return Object.freeze(results.map((result) => ({
      title: typeof result.title === 'string' ? result.title : '(untitled)',
      url: typeof result.url === 'string' ? result.url : '',
      snippet: typeof result.content === 'string' ? result.content : '',
    })))
  }
}
