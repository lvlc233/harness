/**
 * SearXNG 搜索后端：调用实例的 `?format=json` 接口，映射成 `WebSearch`。
 *
 * 不依赖 SDK；base URL 默认读 `SEARXNG_URL`，也可以显式传入。创建时不校验，
 * 第一次调用才失败，方便宿主判断是否配置了搜索。
 *
 * @module @new-harness/search-searxng
 */

import type { WebSearch, WebSearchResult } from '@new-harness/tool-web'

/** `createSearxngSearch()` 的选项。 */
export interface SearxngSearchOptions {
  /** 实例根地址；缺省读 `SEARXNG_URL`。 */
  readonly baseUrl?: string
  /** 可注入的 fetch；测试用。 */
  readonly fetch?: typeof globalThis.fetch
  /** 请求超时；默认 20 秒。 */
  readonly timeoutMs?: number
}

/** 默认超时。 */
const DEFAULT_TIMEOUT_MS = 20_000

/**
 * 创建 SearXNG 搜索后端。
 * @param options - 地址、fetch 与超时。
 * @returns `WebSearch` 函数。
 */
export function createSearxngSearch(options: SearxngSearchOptions = {}): WebSearch {
  const doFetch = options.fetch ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return async (query: string, limit: number): Promise<readonly WebSearchResult[]> => {
    const baseUrl = (options.baseUrl ?? process.env.SEARXNG_URL)?.replace(/\/+$/, '')
    if (baseUrl === undefined || baseUrl.length === 0) {
      throw new Error('SEARXNG_URL is not set')
    }
    const url = `${baseUrl}/search?q=${encodeURIComponent(query)}&format=json`
    const response = await doFetch(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      throw new Error(`searxng search failed: HTTP ${response.status} ${body.slice(0, 200)}`)
    }
    const payload = await response.json() as {
      results?: Array<{ title?: unknown; url?: unknown; content?: unknown; snippet?: unknown }>
    }
    const results = Array.isArray(payload.results) ? payload.results : []
    return Object.freeze(results.slice(0, limit).map((result) => ({
      title: typeof result.title === 'string' ? result.title : '(untitled)',
      url: typeof result.url === 'string' ? result.url : '',
      snippet: typeof result.content === 'string'
        ? result.content
        : typeof result.snippet === 'string' ? result.snippet : '',
    })))
  }
}
