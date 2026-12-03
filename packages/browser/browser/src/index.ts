/**
 * 浏览器 seam：`ctx.browser` 的 service definition。
 *
 * 只声明“打开一个 URL 取回文本/截图”的契约，不启动任何进程。Provider 决定用
 * 本地 headless Edge/Chrome、远程浏览器服务还是测试替身；工具只依赖这组方法。
 * 页面打开后的交互（click/type）不在本层，也不在任何一个 provider 的契约里。
 *
 * @module @new-harness/browser
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'

/** 一次页面打开的结果。 */
export interface BrowserPage {
  /** 请求的 URL（已规范化）。 */
  readonly url: string
  /**
   * 页面声明的最终 URL。
   *
   * provider 能观察到什么就填什么：`--dump-dom` 看不到 HTTP 重定向后的地址，
   * 所以本地 provider 用 `<base href>`（相对请求 URL 解析）作为最终地址，没有
   * 该标签时退回请求 URL。
   */
  readonly finalUrl: string
  /** 页面标题；没有 `<title>` 时省略。 */
  readonly title?: string
  /** 可见文本，已去掉标签、脚本与多余空白。 */
  readonly text: string
}

/** 一次截图的结果。 */
export interface BrowserScreenshot {
  /** 截图文件的绝对路径。 */
  readonly path: string
  /** 像素宽；provider 能确定时给出。 */
  readonly width?: number
  /** 像素高；provider 能确定时给出。 */
  readonly height?: number
}

/** 打开页面时的选项。 */
export interface BrowserOpenOptions {
  /** 超时毫秒；provider 会按自己的上限收窄。 */
  readonly timeoutMs?: number
  /** 导航后的等待预算；provider 决定它对应什么（本地 provider 是 virtual-time-budget）。 */
  readonly waitMs?: number
  /** 取消信号。 */
  readonly signal?: AbortSignal
}

/** 截图时的选项。 */
export interface BrowserScreenshotOptions extends BrowserOpenOptions {
  /** 输出文件路径；省略由 provider 选择默认位置。 */
  readonly path?: string
  /** 视口宽；provider 有默认值。 */
  readonly width?: number
  /** 视口高；provider 有默认值。 */
  readonly height?: number
}

/**
 * 浏览器 provider 的接口。
 *
 * `screenshot` 可选：没有截图能力的 provider 不实现它，由 service 统一报
 * “provider 不支持”，而不是让调用方猜。
 */
export interface BrowserProvider {
  /** provider 名称；同一个 service 内唯一。 */
  readonly name: string
  /**
   * 打开一个 http(s) URL 并取回标题与可见文本。
   * @param url - 绝对 http/https URL。
   * @param options - 超时、等待预算与取消信号。
   * @returns 页面内容。
   */
  fetchPage(url: string, options?: BrowserOpenOptions): Promise<BrowserPage>
  /**
   * 对 http(s) URL 截图并存成文件。
   * @param url - 绝对 http/https URL。
   * @param options - 输出路径、视口尺寸、超时与取消信号。
   * @returns 截图路径与像素尺寸。
   */
  screenshot?(url: string, options?: BrowserScreenshotOptions): Promise<BrowserScreenshot>
}

/** 选择 provider 的请求选项。 */
export interface BrowserRequestOptions extends BrowserOpenOptions {
  /** 要使用的 provider 名；省略时用第一个注册的。 */
  readonly provider?: string
}

/** 截图请求选项；在请求选项上补输出路径与视口。 */
export interface BrowserScreenshotRequestOptions extends BrowserScreenshotOptions {
  /** 要使用的 provider 名；省略时用第一个注册的。 */
  readonly provider?: string
}

/** 浏览器消息层的错误码。 */
export type BrowserErrorCode =
  | 'BROWSER_INVALID_URL'
  | 'BROWSER_NO_PROVIDER'
  | 'BROWSER_UNSUPPORTED'
  | 'BROWSER_NOT_FOUND'
  | 'BROWSER_TIMEOUT'
  | 'BROWSER_FAILED'

/** 带稳定错误码的浏览器错误。 */
export class BrowserError extends Error {
  /** 稳定错误码；调用方可据此分支，不解析消息文本。 */
  readonly code: BrowserErrorCode

  /**
   * @param code - 稳定错误码。
   * @param message - 人类可读说明。
   */
  constructor(code: BrowserErrorCode, message: string) {
    super(message)
    this.name = 'BrowserError'
    this.code = code
  }
}

/**
 * 校验 URL 并只放行 http/https。
 * @param raw - 调用方或模型给的地址。
 * @returns 规范化的 URL 对象。
 */
export function parseHttpUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new BrowserError('BROWSER_INVALID_URL', `invalid URL "${raw}"`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BrowserError(
      'BROWSER_INVALID_URL',
      `unsupported protocol "${url.protocol}"; only http and https are allowed`,
    )
  }
  return url
}

/**
 * 从请求选项里摘出 provider 真正需要的那部分，避免把 `provider` 名字透传下去。
 * @param options - 调用方的请求选项。
 * @returns 只含打开页面所需的字段。
 */
function openOptions(options: BrowserRequestOptions): BrowserOpenOptions {
  return {
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.waitMs === undefined ? {} : { waitMs: options.waitMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  }
}

/** 挂载为 `ctx.browser` 的 provider 注册表。 */
export class BrowserService extends Service {
  /** 已注册的 provider，按注册顺序。 */
  private readonly providers = new Map<string, BrowserProvider>()

  /**
   * @param ctx - 拥有该 service 的 context。
   */
  constructor(ctx: Context) {
    super(ctx, 'browser')
  }

  /**
   * 注册一个 provider；同名只能注册一次。
   * @param provider - provider 实现。
   * @returns 注销该 provider 的 disposer。
   */
  registerProvider(provider: BrowserProvider): () => void {
    if (typeof provider.name !== 'string' || provider.name.length === 0) {
      throw new BrowserError('BROWSER_NO_PROVIDER', 'browser provider needs a non-empty name')
    }
    if (this.providers.has(provider.name)) {
      throw new BrowserError('BROWSER_NO_PROVIDER', `browser provider "${provider.name}" is already registered`)
    }
    this.providers.set(provider.name, provider)
    const providers = this.providers
    return () => {
      if (providers.get(provider.name) === provider) providers.delete(provider.name)
    }
  }

  /**
   * 已注册的 provider 名称，按注册顺序。
   * @returns 冻结的名称数组。
   */
  listProviders(): readonly string[] {
    return Object.freeze([...this.providers.keys()])
  }

  /**
   * 打开一个 http(s) URL。
   * @param url - 绝对 http/https URL。
   * @param options - provider 选择、超时与取消信号。
   * @returns 页面标题与可见文本。
   */
  async fetchPage(url: string, options: BrowserRequestOptions = {}): Promise<BrowserPage> {
    parseHttpUrl(url)
    const provider = this.select(options.provider, 'fetch pages')
    return await provider.fetchPage(url, openOptions(options))
  }

  /**
   * 对一个 http(s) URL 截图。
   * @param url - 绝对 http/https URL。
   * @param options - provider 选择、输出路径、视口与超时。
   * @returns 截图路径与像素尺寸。
   */
  async screenshot(url: string, options: BrowserScreenshotRequestOptions = {}): Promise<BrowserScreenshot> {
    parseHttpUrl(url)
    const provider = this.select(options.provider, 'take screenshots')
    if (provider.screenshot === undefined) {
      throw new BrowserError(
        'BROWSER_UNSUPPORTED',
        `browser provider "${provider.name}" does not support screenshots`,
      )
    }
    return await provider.screenshot(url, {
      ...openOptions(options),
      ...(options.path === undefined ? {} : { path: options.path }),
      ...(options.width === undefined ? {} : { width: options.width }),
      ...(options.height === undefined ? {} : { height: options.height }),
    })
  }

  /**
   * 按名字选一个 provider；省略名字时用第一个注册的。
   * @param name - 调用方指定的 provider 名。
   * @param ability - 用于错误说明的能力描述。
   * @returns 选中的 provider。
   */
  private select(name: string | undefined, ability: string): BrowserProvider {
    const provider = name === undefined ? this.providers.values().next().value : this.providers.get(name)
    if (provider === undefined) {
      throw new BrowserError(
        'BROWSER_NO_PROVIDER',
        name === undefined
          ? `no browser provider is registered; mount @new-harness/browser-local to ${ability}`
          : `no browser provider named "${name}" can ${ability}`,
      )
    }
    return provider
  }
}

declare module 'cordis' {
  interface Context {
    /** 由 `BrowserService` 提供、具体 provider 支持的浏览器服务。 */
    browser: BrowserService
  }
}

export default BrowserService
