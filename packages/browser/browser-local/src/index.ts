/**
 * 本地 headless provider：用系统已安装的 Edge/Chrome 打开页面，不引入新依赖。
 *
 * 抓取走 `--dump-dom`（拿到的是渲染后的 DOM，不是原始 HTML），等待策略是
 * `--virtual-time-budget`：给多少毫秒虚拟时间，页面就有多少毫秒跑脚本。
 * 截图走 `--screenshot` + `--window-size`。两者都用一个临时 `--user-data-dir`
 * 隔离 profile，结束后删除；超时 kill 子进程。浏览器进程本身由注入的 runner
 * 启动，测试因此不需要机器上真的装了浏览器。
 *
 * @module @new-harness/browser-local
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { BrowserError, parseHttpUrl } from '@new-harness/browser'
import type {
  BrowserOpenOptions,
  BrowserPage,
  BrowserProvider,
  BrowserScreenshot,
  BrowserScreenshotOptions,
} from '@new-harness/browser'

/** 默认超时：30 秒；够一个 slow 页面返回，又不会让调用方等到挂死。 */
const DEFAULT_TIMEOUT_MS = 30_000

/** 默认虚拟时间预算：3 秒。 */
const DEFAULT_WAIT_MS = 3_000

/** 默认视口宽。 */
const DEFAULT_WIDTH = 1280

/** 默认视口高。 */
const DEFAULT_HEIGHT = 800

/** 默认可见文本上限：20 万字符；超出的部分截掉，不把整页塞给调用方。 */
const DEFAULT_MAX_TEXT_CHARS = 200_000

/** DOM 输出的字节上限：4 MiB；防止异常页面把进程内存撑爆。 */
const MAX_STDOUT_BYTES = 4 * 1024 * 1024

/** 一次浏览器进程执行的结果。 */
export interface BrowserProcessResult {
  /** 退出码；被信号终止时可能是 null。 */
  readonly code: number | null
  /** 终止信号。 */
  readonly signal: NodeJS.Signals | null
  /** 标准输出（`--dump-dom` 的 DOM 或空）。 */
  readonly stdout: string
  /** 标准错误；Chrome 的扩展告警也在这里，不代表失败。 */
  readonly stderr: string
  /** 是否因超时被 kill。 */
  readonly timedOut: boolean
}

/** 执行浏览器进程的选项。 */
export interface BrowserProcessOptions {
  /** 超时毫秒；到点由 runner 负责 kill。 */
  readonly timeoutMs: number
  /** 取消信号；abort 时 runner 也应 kill。 */
  readonly signal?: AbortSignal
}

/**
 * 启动浏览器进程的 runner。
 *
 * 生产实现是 {@link spawnBrowserProcess}；测试注入替身来断言参数、模拟超时，
 * 不真的起浏览器。
 */
export type BrowserProcessRunner = (
  executable: string,
  args: readonly string[],
  options: BrowserProcessOptions,
) => Promise<BrowserProcessResult>

/** 查找浏览器可执行文件时的选项。 */
export interface FindBrowserOptions {
  /** 显式可执行文件路径；优先于环境变量与常见路径。 */
  readonly executablePath?: string
  /** 读取 `BROWSER_PATH` 的环境变量表；默认 `process.env`。 */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** 目标平台；默认当前平台。 */
  readonly platform?: NodeJS.Platform
  /** 文件存在性判断；测试注入。 */
  readonly exists?: (path: string) => boolean
}

/** `LocalBrowserProvider` 的选项。 */
export interface LocalBrowserOptions {
  /** 显式可执行文件路径；优先于环境变量与常见路径。 */
  readonly executablePath?: string
  /** 读取 `BROWSER_PATH` 的环境变量表；默认 `process.env`。 */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** 目标平台；默认当前平台。 */
  readonly platform?: NodeJS.Platform
  /** 文件存在性判断；测试注入。 */
  readonly exists?: (path: string) => boolean
  /** 默认超时；默认 30 秒。 */
  readonly timeoutMs?: number
  /** 默认虚拟时间预算；默认 3 秒。 */
  readonly waitMs?: number
  /** 默认视口宽；默认 1280。 */
  readonly width?: number
  /** 默认视口高；默认 800。 */
  readonly height?: number
  /** 可见文本上限；默认 20 万字符。 */
  readonly maxTextChars?: number
  /** 临时 user-data-dir 的父目录；默认系统临时目录。 */
  readonly tempRoot?: string
  /** 注入的进程 runner；默认真的启动浏览器。 */
  readonly run?: BrowserProcessRunner
}

/**
 * 列出某个平台上的常见浏览器路径；只包含绝对路径，判断存在即可用。
 * @param platform - 目标平台。
 * @param env - 环境变量表，用于 Windows 的安装目录。
 * @returns 候选路径，按偏好排序。
 */
function commonExecutablePaths(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  if (platform === 'win32') {
    const programFiles = env.ProgramFiles ?? 'C:\\Program Files'
    const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    const localAppData = env.LOCALAPPDATA
    return [
      join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...(localAppData === undefined
        ? []
        : [join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')]),
    ]
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ]
  }
  return [
    '/usr/bin/microsoft-edge',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]
}

/**
 * 找一个可用的 Edge/Chrome 可执行文件。
 *
 * 顺序：显式 `executablePath` → 环境变量 `BROWSER_PATH` → 平台常见安装路径。
 * 显式配置优先、即使它不存在也原样返回：配置写错时应该报出那个路径，而不是
 * 悄悄换成另一台浏览器。只有常见路径才按存在性筛选。一个都没有时返回
 * undefined，让调用方给出带提示的错误。
 * @param options - 显式路径、环境变量、平台与存在性判断。
 * @returns 可执行文件路径；找不到时为 undefined。
 */
export function findBrowserExecutable(options: FindBrowserOptions = {}): string | undefined {
  const env = options.env ?? process.env
  const configured = options.executablePath ?? env.BROWSER_PATH
  if (configured !== undefined && configured.length > 0) return configured
  const exists = options.exists ?? existsSync
  return commonExecutablePaths(options.platform ?? process.platform, env)
    .find((candidate) => exists(candidate))
}

/**
 * 把子进程 stdout/stderr 压成有界字符串。
 * @param chunk - 新到的数据块。
 * @param collected - 已收集的文本。
 * @returns 追加后的文本；超过上限时保持不变。
 */
function appendBounded(chunk: Buffer, collected: string): string {
  if (Buffer.byteLength(collected, 'utf8') >= MAX_STDOUT_BYTES) return collected
  return collected + chunk.toString('utf8')
}

/**
 * 真正启动浏览器进程：收集输出，超时或取消时 kill。
 *
 * kill 只作用于直接子进程；浏览器再拉起的渲染进程可能稍后才退出，临时
 * user-data-dir 的删除因此是尽力而为。
 * @param executable - 浏览器可执行文件。
 * @param args - 已拼好的命令行参数。
 * @param options - 超时与取消信号。
 * @returns 退出码、信号与有界输出。
 */
export function spawnBrowserProcess(
  executable: string,
  args: readonly string[],
  options: BrowserProcessOptions,
): Promise<BrowserProcessResult> {
  return new Promise<BrowserProcessResult>((resolvePromise, reject) => {
    const child = spawn(executable, [...args], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let timer: NodeJS.Timeout | undefined
    let killTimer: NodeJS.Timeout | undefined
    const onAbort = (): void => {
      child.kill()
    }
    const stopTimers = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      if (killTimer !== undefined) clearTimeout(killTimer)
      options.signal?.removeEventListener('abort', onAbort)
    }
    const settle = (code: number | null, signal: NodeJS.Signals | null, extra = ''): void => {
      if (settled) return
      settled = true
      stopTimers()
      resolvePromise({ code, signal, stdout, stderr: `${stderr}${extra}`, timedOut })
    }
    timer = setTimeout(() => {
      timedOut = true
      child.kill()
      // 一次 SIGTERM 不退出就补 SIGKILL，避免调用方被挂住的进程拖死。
      killTimer = setTimeout(() => {
        child.kill('SIGKILL')
        settle(null, 'SIGKILL', '\nbrowser process did not exit after kill')
      }, 2_000)
    }, Math.max(1, options.timeoutMs))
    options.signal?.addEventListener('abort', onAbort, { once: true })
    // 进来就已经取消：spawn 之后立刻 kill，不让它留着跑。
    if (options.signal?.aborted === true) child.kill()
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = appendBounded(chunk, stdout)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = appendBounded(chunk, stderr)
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      stopTimers()
      reject(error)
    })
    child.on('close', (code, signal) => {
      settle(code, signal)
    })
  })
}

/**
 * 解掉最常见的 HTML 实体。
 * @param text - 已去标签的文本。
 * @returns 替换后的文本。
 */
function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCodePoint(Number(code)))
}

/**
 * 取 `<body>` 里的内容；没有 body 时退回整份文档。
 *
 * `--dump-dom` 的输出包含 `<head>`，标题、meta 与样式不属于可见正文，所以
 * 从 body 内开始转换。
 * @param html - `--dump-dom` 的输出。
 * @returns 参与正文转换的 HTML 片段。
 */
function visibleHtml(html: string): string {
  const match = /<body\b[^>]*>([\s\S]*)<\/body>/i.exec(html)
  return match?.[1] ?? html.replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, ' ')
}

/**
 * 把渲染后的 DOM 压成可见文本。
 *
 * 去掉 script/style/noscript/template/svg/注释；块级结束标签与 `<br>` 换成
 * 换行；其余标签去掉；空白压成单个空格，连续空行压成两行。
 * @param html - `--dump-dom` 的输出。
 * @returns 纯文本。
 */
function htmlToText(html: string): string {
  return decodeEntities(
    visibleHtml(html)
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, ' ')
      .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|blockquote|pre|table|ul|ol)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * 取 `<title>` 的文本。
 * @param html - `--dump-dom` 的输出。
 * @returns 标题；没有标题时为 undefined。
 */
function readTitle(html: string): string | undefined {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  if (match?.[1] === undefined) return undefined
  const title = decodeEntities(match[1]).replace(/\s+/g, ' ').trim()
  return title.length === 0 ? undefined : title
}

/**
 * 取 `<base href>` 解析出的页面地址；`--dump-dom` 看不到重定向，这是唯一线索。
 * @param html - `--dump-dom` 的输出。
 * @param requested - 请求的 URL。
 * @returns 最终地址。
 */
function readFinalUrl(html: string, requested: URL): string {
  const match = /<base\b[^>]*href=["']([^"']+)["']/i.exec(html)
  if (match?.[1] === undefined) return requested.href
  try {
    return new URL(decodeEntities(match[1]), requested).href
  } catch {
    return requested.href
  }
}

/**
 * 按字符上限截断。
 * @param text - 原始文本。
 * @param maxChars - 字符上限。
 * @returns 截断后的文本。
 */
function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n[truncated: ${text.length - maxChars} chars omitted]`
}

/** 本地 headless Edge/Chrome provider。 */
export class LocalBrowserProvider implements BrowserProvider {
  /** 固定名字，便于 `ctx.browser.fetchPage(url, { provider: 'local' })` 选择。 */
  readonly name = 'local'

  private readonly options: LocalBrowserOptions
  private readonly timeoutMs: number
  private readonly waitMs: number
  private readonly width: number
  private readonly height: number
  private readonly maxTextChars: number
  private readonly tempRoot: string
  private readonly run: BrowserProcessRunner

  /**
   * @param options - 可执行文件来源、默认限制与注入的 runner。
   */
  constructor(options: LocalBrowserOptions = {}) {
    this.options = options
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.waitMs = options.waitMs ?? DEFAULT_WAIT_MS
    this.width = options.width ?? DEFAULT_WIDTH
    this.height = options.height ?? DEFAULT_HEIGHT
    this.maxTextChars = options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS
    this.tempRoot = options.tempRoot ?? tmpdir()
    this.run = options.run ?? spawnBrowserProcess
  }

  /**
   * 按请求的 URL 打开页面并取回标题与可见文本。
   * @param url - 绝对 http/https URL。
   * @param options - 超时、等待预算与取消信号。
   * @returns 页面内容。
   */
  async fetchPage(url: string, options: BrowserOpenOptions = {}): Promise<BrowserPage> {
    const target = parseHttpUrl(url)
    const executable = this.executable()
    const timeoutMs = Math.min(options.timeoutMs ?? this.timeoutMs, this.timeoutMs)
    const waitMs = options.waitMs ?? this.waitMs
    const profileDir = await this.createProfileDir()
    try {
      const result = await this.run(executable, [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        `--user-data-dir=${profileDir}`,
        `--virtual-time-budget=${waitMs}`,
        '--dump-dom',
        target.href,
      ], {
        timeoutMs,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      if (result.timedOut) {
        throw new BrowserError('BROWSER_TIMEOUT', `browser timed out after ${timeoutMs}ms while opening ${target.href}`)
      }
      if (result.stdout.trim().length === 0) {
        throw new BrowserError('BROWSER_FAILED', `browser returned no DOM for ${target.href}${stderrHint(result)}`)
      }
      const html = result.stdout
      const title = readTitle(html)
      return Object.freeze({
        url: target.href,
        finalUrl: readFinalUrl(html, target),
        ...(title === undefined ? {} : { title }),
        text: truncate(htmlToText(html), this.maxTextChars),
      })
    } finally {
      await this.removeProfileDir(profileDir)
    }
  }

  /**
   * 按请求的 URL 截图并存成 PNG。
   * @param url - 绝对 http/https URL。
   * @param options - 输出路径、视口、超时与取消信号。
   * @returns 截图路径与像素尺寸。
   */
  async screenshot(url: string, options: BrowserScreenshotOptions = {}): Promise<BrowserScreenshot> {
    const target = parseHttpUrl(url)
    const executable = this.executable()
    const timeoutMs = Math.min(options.timeoutMs ?? this.timeoutMs, this.timeoutMs)
    const waitMs = options.waitMs ?? this.waitMs
    const width = options.width ?? this.width
    const height = options.height ?? this.height
    const path = resolve(options.path ?? join(this.tempRoot, `new-harness-browser-${Date.now()}-${process.pid}.png`))
    const profileDir = await this.createProfileDir()
    try {
      const result = await this.run(executable, [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        `--user-data-dir=${profileDir}`,
        `--virtual-time-budget=${waitMs}`,
        `--window-size=${width}x${height}`,
        '--hide-scrollbars',
        `--screenshot=${path}`,
        target.href,
      ], {
        timeoutMs,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      if (result.timedOut) {
        throw new BrowserError('BROWSER_TIMEOUT', `browser timed out after ${timeoutMs}ms while capturing ${target.href}`)
      }
      const exists = this.options.exists ?? existsSync
      if (!exists(path)) {
        throw new BrowserError(
          'BROWSER_FAILED',
          `browser did not write a screenshot to ${path}${stderrHint(result)}`,
        )
      }
      return Object.freeze({ path, width, height })
    } finally {
      await this.removeProfileDir(profileDir)
    }
  }

  /**
   * 解析可执行文件；显式配置指向不存在的文件或完全没有浏览器时都抛稳定错误。
   * @returns 可执行文件路径。
   */
  private executable(): string {
    const executable = findBrowserExecutable({
      ...(this.options.executablePath === undefined ? {} : { executablePath: this.options.executablePath }),
      ...(this.options.env === undefined ? {} : { env: this.options.env }),
      ...(this.options.platform === undefined ? {} : { platform: this.options.platform }),
      ...(this.options.exists === undefined ? {} : { exists: this.options.exists }),
    })
    if (executable === undefined) {
      throw new BrowserError(
        'BROWSER_NOT_FOUND',
        'no Edge or Chrome executable was found; install Microsoft Edge or Google Chrome, '
          + 'set BROWSER_PATH to the browser executable, or pass executablePath',
      )
    }
    const exists = this.options.exists ?? existsSync
    if (!exists(executable)) {
      // 显式配置了路径：报这个路径本身，不悄悄换成别的浏览器。
      throw new BrowserError(
        'BROWSER_NOT_FOUND',
        `configured browser executable "${executable}" does not exist; install Microsoft Edge or Google Chrome, `
          + 'or point BROWSER_PATH/executablePath at an installed browser',
      )
    }
    return executable
  }

  /**
   * 建一个一次性的 user-data-dir。
   * @returns 新建的临时目录。
   */
  private async createProfileDir(): Promise<string> {
    return await mkdtemp(join(this.tempRoot, 'new-harness-browser-'))
  }

  /**
   * 删掉一次性的 user-data-dir；浏览器可能还持有句柄，删不掉不影响结果。
   * @param path - 要删除的临时目录。
   */
  private async removeProfileDir(path: string): Promise<void> {
    await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {
      // 删除是尽力而为：Windows 上渲染进程可能晚几毫秒才释放文件句柄。
    })
  }
}

/**
 * 把浏览器 stderr 的尾部压成错误说明；没有输出时返回空串。
 * @param result - 一次浏览器进程结果。
 * @returns 以分号开头的简短说明，或空串。
 */
function stderrHint(result: BrowserProcessResult): string {
  const detail = result.stderr.replace(/\s+/g, ' ').trim()
  if (detail.length === 0) return ''
  const tail = detail.length > 300 ? `…${detail.slice(-300)}` : detail
  return `; browser stderr: ${tail}`
}
