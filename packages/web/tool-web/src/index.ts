/**
 * 网络工具：`fetch_url` 永远注册；`web_search` 只在调用方提供搜索后端时注册。
 *
 * fetch 只接受 http/https，限制响应字节数；HTML 会被转成纯文本。搜索是一个
 * 函数 seam：具体 provider（Tavily、Bing、SearXNG……）由宿主决定，不在本包。
 *
 * @module @new-harness/tool-web
 */

import type { Context } from 'cordis'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** 一条搜索结果。 */
export interface WebSearchResult {
  /** 标题。 */
  readonly title: string
  /** 链接。 */
  readonly url: string
  /** 摘要。 */
  readonly snippet: string
}

/** 搜索后端；返回按相关度排序的结果。 */
export type WebSearch = (query: string, limit: number) => Promise<readonly WebSearchResult[]>

/** `mountWebTools()` 的选项。 */
export interface WebToolOptions {
  /** 可选的搜索后端；没有时不注册 `web_search`。 */
  readonly search?: WebSearch
  /** 可注入的 fetch；测试用。 */
  readonly fetch?: typeof globalThis.fetch
  /** 请求超时；默认 30 秒。 */
  readonly timeoutMs?: number
  /** 响应字节上限；默认 256 KiB。 */
  readonly maxBytes?: number
}

/** 默认超时：30 秒。 */
const DEFAULT_TIMEOUT_MS = 30_000

/** 默认响应上限：256 KiB。 */
const DEFAULT_MAX_BYTES = 256 * 1024

/**
 * 校验并规范化 URL。
 * @param raw - 输入值。
 * @returns URL 对象。
 */
function parseUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`invalid URL "${raw}"`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`unsupported protocol "${url.protocol}"; only http and https are allowed`)
  }
  return url
}

/**
 * 把 HTML 粗略转成纯文本。
 * @param html - 原始 HTML。
 * @returns 去掉脚本、样式、标签与常见实体后的文本。
 */
function htmlToText(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * 读取响应体，最多 maxBytes。
 * @param response - fetch 响应。
 * @param maxBytes - 字节上限。
 * @returns 文本与是否截断。
 */
async function readLimited(response: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (response.body === null) return { text: '', truncated: false }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value === undefined) continue
    const remaining = maxBytes - total
    if (value.byteLength > remaining) {
      chunks.push(value.subarray(0, Math.max(0, remaining)))
      truncated = true
      await reader.cancel()
      break
    }
    chunks.push(value)
    total += value.byteLength
  }
  const merged = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0))
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { text: new TextDecoder().decode(merged), truncated }
}

/**
 * 挂载网络工具。
 * @param ctx - 拥有 tools 服务的 context。
 * @param options - 搜索后端、fetch 与限制。
 * @returns 移除这些工具的 disposer。
 */
export function mountWebTools(ctx: Context, options: WebToolOptions = {}): () => void {
  const doFetch = options.fetch ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const disposers: Array<() => void> = []

  const fetchTool: ToolDefinition = {
    name: 'fetch_url',
    description: 'Fetch an http(s) URL and return its text content (HTML is converted to text).',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Absolute http or https URL.' },
        maxBytes: { type: 'number', description: 'Optional response byte cap.' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    execute: async (input, context): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const value = input as Record<string, unknown>
      if (typeof value.url !== 'string' || value.url.length === 0) throw new Error('"url" must be a non-empty string')
      const url = parseUrl(value.url)
      const requested = value.maxBytes
      const limit = typeof requested === 'number' && Number.isFinite(requested) && requested > 0
        ? Math.min(requested, maxBytes)
        : maxBytes
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)])
      const response = await doFetch(url, { signal, redirect: 'follow' })
      const { text, truncated } = await readLimited(response, limit)
      const type = response.headers.get('content-type') ?? ''
      const body = type.includes('html') ? htmlToText(text) : text
      return {
        content: `HTTP ${response.status} ${type}${truncated ? ' [truncated]' : ''}\n\n${body}`,
      }
    },
  }
  disposers.push(ctx.tools.declare(fetchTool))

  if (options.search !== undefined) {
    const search = options.search
    const searchTool: ToolDefinition = {
      name: 'web_search',
      description: 'Search the web and return titles, URLs, and snippets.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query.' },
          limit: { type: 'number', description: 'Maximum results; default 5.' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      execute: async (input): Promise<ToolResult> => {
        if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
        const value = input as Record<string, unknown>
        if (typeof value.query !== 'string' || value.query.trim().length === 0) {
          throw new Error('"query" must be a non-empty string')
        }
        const requested = value.limit
        const limit = typeof requested === 'number' && Number.isInteger(requested) && requested > 0
          ? Math.min(requested, 10)
          : 5
        const results = await search(value.query.trim(), limit)
        if (results.length === 0) return { content: '(no results)' }
        return {
          content: results
            .map((result) => `- ${result.title}\n  ${result.url}\n  ${result.snippet}`)
            .join('\n'),
        }
      },
    }
    disposers.push(ctx.tools.declare(searchTool))
  }

  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
