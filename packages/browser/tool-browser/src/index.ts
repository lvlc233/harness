/**
 * 浏览器工具：`browser_open` 取回页面标题与可见文本，`browser_screenshot`
 * 截图存文件。
 *
 * 工具只依赖 `ctx.browser`，不启动进程、不认识 Edge/Chrome；URL 在这里先按
 * http/https 校验一次，再交给 provider。截图输出路径被约束在 `ctx.fs` 的根内。
 * 正文按字符上限截断，避免把整页 DOM 塞进模型上下文。
 *
 * @module @new-harness/tool-browser
 */

import { resolve, sep } from 'node:path'
import type { Context } from 'cordis'
import { BrowserService, parseHttpUrl } from '@new-harness/browser'
import type { FsService } from '@new-harness/fs'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** `mountBrowserTools()` 的选项。 */
export interface BrowserToolOptions {
  /** 显式 browser service；缺省使用 `ctx.browser`。 */
  readonly browser?: BrowserService
  /** 要使用的 provider 名；缺省用第一个注册的。 */
  readonly provider?: string
  /**
   * `browser_screenshot` 的输出根目录。
   *
   * 缺省读 `ctx.fs.root()`，再缺省用进程工作目录。模型给的 `path` 必须落在
   * 这个根内：截图写出工作区和 `write_file` 写出工作区是同一种越界。
   */
  readonly root?: string
  /** `browser_open` 返回正文的字符上限；默认 4000。 */
  readonly maxChars?: number
  /** 一次打开的默认超时毫秒；缺省交给 provider。 */
  readonly timeoutMs?: number
}

/** 默认正文字符上限。 */
const DEFAULT_MAX_CHARS = 4000

/**
 * 从工具输入里取一个必填字符串。
 * @param input - 模型给的值。
 * @param key - 字段名。
 * @returns 字符串。
 */
function requireString(input: unknown, key: string): string {
  if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
  const value = (input as Record<string, unknown>)[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`"${key}" must be a non-empty string`)
  }
  return value
}

/**
 * 把截图输出路径限制在根目录内。
 * @param root - 已解析的根目录。
 * @param path - 模型给的路径；相对路径相对根目录。
 * @returns 绝对路径。
 */
function insideRoot(root: string, path: string): string {
  const target = resolve(root, path)
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error(`"path" escapes the filesystem root: ${path}`)
  }
  return target
}

/**
 * 挂载两个浏览器工具。
 * @param ctx - 拥有 tools 服务与 browser service 的 context。
 * @param options - 显式 provider、正文上限与超时。
 * @returns 移除这些工具的 disposer。
 */
export function mountBrowserTools(ctx: Context, options: BrowserToolOptions = {}): () => void {
  const browser = options.browser ?? ctx.browser
  if (browser === undefined) {
    throw new Error('mountBrowserTools requires a browser provider; mount @new-harness/browser + @new-harness/browser-local or pass options.browser')
  }
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS
  const disposers: Array<() => void> = []

  /**
   * 截图输出根目录：显式选项 → `ctx.fs.root()` → 进程工作目录。
   *
   * 每次调用时解析：fs provider 可能比工具晚挂载，捕获一次会拿不到根。
   * @returns 已解析的绝对根目录。
   */
  const workspaceRoot = (): string => {
    if (options.root !== undefined) return resolve(options.root)
    // 运行时可能还没挂 fs provider，所以先在类型上留出 undefined。
    const fs: FsService | undefined = ctx.fs
    const fromFs = fs === undefined ? undefined : fs.root?.()
    return resolve(fromFs ?? process.cwd())
  }

  const openTool: ToolDefinition = {
    name: 'browser_open',
    description: 'Open an http(s) URL in a headless browser and return the page title and visible text.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Absolute http or https URL.' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      const url = parseHttpUrl(requireString(input, 'url'))
      const page = await browser.fetchPage(url.href, {
        ...(options.provider === undefined ? {} : { provider: options.provider }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      })
      const truncated = page.text.length > maxChars
      const text = truncated ? page.text.slice(0, maxChars) : page.text
      const body = text.length === 0 ? '(no visible text)' : text
      return {
        content: `${page.title ?? '(no title)'}\n${page.finalUrl}\n\n${body}${truncated ? '\n[truncated]' : ''}`,
      }
    },
  }
  disposers.push(ctx.tools.declare(openTool))

  const screenshotTool: ToolDefinition = {
    name: 'browser_screenshot',
    description: 'Capture an http(s) URL as a PNG file and return the saved path.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Absolute http or https URL.' },
        path: { type: 'string', description: 'Optional output PNG path inside the working directory; the provider picks a default when omitted.' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      const url = parseHttpUrl(requireString(input, 'url'))
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const requested = (input as Record<string, unknown>).path
      if (requested !== undefined && (typeof requested !== 'string' || requested.length === 0)) {
        throw new Error('"path" must be a non-empty string when given')
      }
      // 路径必须先落到根内再交给 provider：provider 只认识绝对路径，不知道工作区。
      const path = requested === undefined ? undefined : insideRoot(workspaceRoot(), requested as string)
      const shot = await browser.screenshot(url.href, {
        ...(options.provider === undefined ? {} : { provider: options.provider }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(path === undefined ? {} : { path }),
      })
      const size = shot.width === undefined || shot.height === undefined ? '' : ` (${shot.width}x${shot.height})`
      return { content: `screenshot saved to ${shot.path}${size}` }
    },
  }
  disposers.push(ctx.tools.declare(screenshotTool))

  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
