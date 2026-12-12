/**
 * Web 壳：只做静态页面与反向代理。
 *
 * 一个 home 的宿主事实（record、session、capability）由独立的 hostd 拥有；这个
 * 进程不创建 harness、不建 capability daemon，只把 `/api/*` 与 `/ui-plugins/*`
 * 转发给 hostd，并把 `<home>/records/daemon.json` 当成唯一发现来源。
 *
 * 没有 hostd 时：页面照常伺服（前端会显示离线），API 返回 503；绝不在这里偷偷
 * 起第二个写者。唯一的例外是单进程嵌入模式：`startWebHost()` 在没有发现文件时
 * 为测试/开发内嵌一个 hostd（同一个包里的同一份宿主实现），一旦发现文件存在就
 * 只代理、不接管。
 *
 * @module @new-harness/web/server
 */

import { readFile, realpath, stat } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, ServerResponse, ClientRequest } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import type { HarnessOptions } from '@new-harness/base'
import { isLoopbackBindHost, isLoopbackHostHeader, isSameOriginRequest, isStateChangingMethod } from '@new-harness/host-api'
import { createTokenAuth, tokenFromUrl } from '@new-harness/auth'
import { resolveHarnessHome } from '@new-harness/home-paths'
import { DEFAULT_PROFILE_NAME, profileDataHome } from '@new-harness/profile'
import { readReleaseManifest } from '../../../packages/release/src/index.ts'
import { startHostd, webHarnessOptions } from '../../hostd/src/hostd.ts'
import type { Hostd, HostdOptions } from '../../hostd/src/hostd.ts'

// 入口一致性测试需要同一份 profile → harness 选项换算；Web 与 hostd 共用实现。
export { webHarnessOptions }

/**
 * `startWebHost()` 的选项。
 *
 * 字段与宿主选项同形，但 Web 壳只把需要转发的部分交给 hostd；`port`/`host`
 * 是 Web 壳自己的监听地址。
 */
export interface WebHostOptions extends Omit<HarnessOptions, 'profile'> {
  /** Web 壳监听端口；默认 4173，0 表示随机端口。 */
  readonly port?: number
  /** 监听地址；默认 `127.0.0.1`。非 loopback 必须带 token。 */
  readonly host?: string
  /** 显式指定 hostd 地址；省略时读 `<home>/records/daemon.json`。 */
  readonly hostdUrl?: string
  /** 没有交互审批时允许 shell 命令；只在嵌入模式转交给 hostd。 */
  readonly yes?: boolean
  /** Bearer token；缺省读 `HARNESS_WEB_TOKEN`。 */
  readonly token?: string
  /** 能力 profile 名；缺省 `default`。 */
  readonly profile?: string
  /** base harness home；缺省按 `HARNESS_HOME` 或 `<cwd>/.harness`。 */
  readonly home?: string
}

/** 一个运行中的 Web 壳。 */
export interface WebHost {
  /** 根地址。 */
  readonly url: string
  /** 当前 active record id；hostd 离线时为空串。 */
  readonly sessionId: string
  /** 停止 HTTP 服务；嵌入模式还会关闭内嵌的 hostd。 */
  close(): Promise<void>
}

/** 静态文件按扩展名的 content-type。 */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

/**
 * 找到前端产物目录与入口。
 * @param source - 产物目录。
 * @returns 真实目录与入口 HTML；产物缺失时为 undefined。
 */
async function findDist(source: string | URL): Promise<{ dir: string; index: string } | undefined> {
  try {
    const dir = await realpath(source)
    return { dir, index: await readFile(join(dir, 'index.html'), 'utf8') }
  } catch {
    return undefined
  }
}

/** 一次壳产物解析的结果。 */
interface ShellSource {
  /** dist 根目录。 */
  readonly dir: string
  /** 入口 HTML 文本。 */
  readonly index: string
  /** 产物来源：显式 HARNESS_DIST，或 supervisor current artifact。 */
  readonly origin: 'explicit-dist' | 'supervisor'
}

/**
 * 解析当前要伺服的 Studio 壳。
 *
 * - 显式 HARNESS_DIST：开发/测试覆盖，直接用它；
 * - 否则读 `<home>/supervisor/state.json` 的 current artifact，按 release.json
 *   的 shell/entry 伺服。supervisor 不在、state 坏、artifact 缺失都明确失败，
 *   绝不回落到仓库里的源 dist。
 * @param dataHome - 运行时数据根。
 * @returns 壳产物。
 */
async function resolveShellSource(dataHome: string): Promise<ShellSource> {
  const explicit = process.env.HARNESS_DIST
  if (explicit !== undefined && explicit !== '') {
    const found = await findDist(explicit)
    if (found === undefined) {
      throw new Error(`shell build not found at HARNESS_DIST=${explicit}; point it at a built directory with index.html`)
    }
    return { dir: found.dir, index: found.index, origin: 'explicit-dist' }
  }
  const statePath = join(dataHome, 'supervisor', 'state.json')
  let stateText: string
  try {
    stateText = await readFile(statePath, 'utf8')
  } catch (error) {
    throw new Error(
      `no supervisor world for this home (${statePath}): start new-harness-supervisor and roll out a release before opening the web shell (${error instanceof Error ? error.message : String(error)})`,
    )
  }
  let state: unknown
  try {
    state = JSON.parse(stateText)
  } catch (error) {
    throw new Error(`supervisor state ${statePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  const current = typeof state === 'object' && state !== null ? (state as { current?: unknown }).current : undefined
  if (typeof current !== 'object' || current === null) {
    throw new Error(`supervisor state ${statePath} has no current world; the web shell has nothing to serve`)
  }
  const directory = (current as { directory?: unknown }).directory
  if (typeof directory !== 'string' || directory === '') {
    throw new Error(`supervisor state ${statePath} current world has no artifact directory`)
  }
  const manifest = await readReleaseManifest(directory).catch((error: unknown) => {
    throw new Error(`current release artifact ${directory} is unreadable: ${error instanceof Error ? error.message : String(error)}`)
  })
  const dir = join(directory, manifest.shell)
  const index = await readFile(join(dir, manifest.entry), 'utf8').catch((error: unknown) => {
    throw new Error(`current release shell ${dir} has no entry ${manifest.entry}: ${error instanceof Error ? error.message : String(error)}`)
  })
  return { dir, index, origin: 'supervisor' }
}

/**
 * 服务产物目录里的一个静态文件。
 * @param root - 产物目录的真实绝对路径。
 * @param pathname - 已解码的请求路径。
 * @param response - 响应。
 * @returns 是否已写出响应。
 */
async function serveStatic(root: string, pathname: string, response: ServerResponse): Promise<boolean> {
  try {
    const target = await realpath(resolve(root, `.${pathname}`))
    const relative = target.slice(root.length + 1)
    // 入口页在这里不直接放行，交给带鉴权的页面分支。
    if (relative === 'index.html' || relative === '..' || relative.startsWith(`..${sep}`)) return false
    const info = await stat(target)
    if (!info.isFile()) return false
    const body = await readFile(target)
    response.writeHead(200, {
      'content-type': CONTENT_TYPES[extname(target)] ?? 'application/octet-stream',
      'content-length': body.byteLength,
    })
    response.end(body)
    return true
  } catch {
    return false
  }
}

/**
 * 读一个 home 的 hostd 发现文件。
 * @param home - 运行时数据根。
 * @returns hostd 地址；没有发现文件时 undefined。
 */
async function discoveredHostd(home: string): Promise<string | undefined> {
  try {
    const parsed = JSON.parse(await readFile(join(home, 'records', 'daemon.json'), 'utf8')) as { url?: unknown }
    return typeof parsed.url === 'string' && parsed.url !== '' ? parsed.url : undefined
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * 把请求转发给 hostd。
 *
 * 转发时去掉浏览器 Origin/Referer（hostd 用 Host 与自己比，跨站判据已由 Web 壳
 * 覆盖），把 Host 改成 hostd 自己的 host；响应（含 SSE）逐字节透传，客户端断开
 * 时销毁上游连接。
 *
 * @param upstreamUrl - hostd 根地址。
 * @param request - 客户端请求。
 * @param response - 客户端响应。
 */
function proxyToHostd(upstreamUrl: string, request: IncomingMessage, response: ServerResponse): void {
  let upstream: URL
  try {
    upstream = new URL(upstreamUrl)
  } catch {
    response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
    response.end(JSON.stringify({ error: 'hostd discovery has an invalid url' }))
    return
  }
  const headers: Record<string, string | string[] | undefined> = { ...request.headers }
  delete headers.origin
  delete headers.referer
  headers.host = upstream.host
  const proxy: ClientRequest = httpRequest({
    protocol: upstream.protocol,
    hostname: upstream.hostname,
    port: upstream.port,
    path: request.url ?? '/',
    method: request.method,
    headers,
  }, (upstreamResponse) => {
    response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers)
    upstreamResponse.pipe(response)
  })
  proxy.on('error', (error) => {
    if (response.headersSent) {
      response.destroy()
      return
    }
    response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
    response.end(JSON.stringify({ error: `hostd is offline: ${error.message}` }))
  })
  request.on('aborted', () => proxy.destroy())
  response.on('close', () => proxy.destroy())
  request.pipe(proxy)
}

/**
 * 承载 token 的 cookie 名。
 *
 * 浏览器给子资源（`<script src>`、样式、字体）发请求时带不上查询参数，也不会
 * 继承 Bearer 头；只有 cookie 会随同源请求一起回来。所以带 `?token=` 打开一次
 * 之后，服务端把同一个串放进 cookie，后续请求就能继续通过鉴权。
 */
const TOKEN_COOKIE = 'harness_token'

/**
 * 从 Cookie 头里取会话 token。
 * @param request - 请求。
 * @returns token；没有该 cookie 或值为空时为 undefined。
 */
function tokenFromCookie(request: IncomingMessage): string | undefined {
  const header = request.headers.cookie
  if (header === undefined) return undefined
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index < 0 || part.slice(0, index).trim() !== TOKEN_COOKIE) continue
    const value = part.slice(index + 1).trim()
    return value.length === 0 ? undefined : value
  }
  return undefined
}

/**
 * 把 URL 里的 token 落成会话 cookie 的 `Set-Cookie` 值。
 *
 * `HttpOnly` 让页面脚本读不到它，`SameSite=Strict` 让别的站点带不上它；这里没有
 * TLS，所以不加 `Secure`——否则 http 下浏览器根本不会回传。
 * @param token - 已校验通过的 token。
 * @returns `Set-Cookie` 头的值。
 */
function tokenCookie(token: string): string {
  return `${TOKEN_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict`
}

/**
 * 启动 Web 壳（静态页面 + hostd 反向代理）。
 * @param options - 监听地址、token 与目标任务。
 * @param hostdUrl - hostd 地址；省略时每次请求读发现文件。
 * @returns 运行中的 Web 壳。
 */
async function startWebShell(options: WebHostOptions, hostdUrl?: string): Promise<WebHost> {
  const cwd = options.cwd ?? process.cwd()
  const bindHost = options.host ?? '127.0.0.1'
  const loopbackBind = isLoopbackBindHost(bindHost)
  const auth = createTokenAuth({ ...(options.token === undefined ? {} : { token: options.token }) })
  if (!loopbackBind && auth === undefined) {
    throw new Error(
      `refusing to bind ${bindHost} without a token; pass --token (or HARNESS_WEB_TOKEN) or bind 127.0.0.1`,
    )
  }
  const baseHome = options.home ?? resolveHarnessHome(process.env, cwd)
  const dataHome = profileDataHome(baseHome, options.profile ?? DEFAULT_PROFILE_NAME)
  // 启动即解析一次：没有壳来源就明确失败（不回落源 dist）。
  await resolveShellSource(dataHome)

  /**
   * 判断请求是否带了被接受的 token。
   * @param request - 请求。
   * @returns 通过鉴权时为 true。
   */
  const authorized = (request: IncomingMessage): boolean => {
    if (auth === undefined) return true
    if (auth.check(request.headers.authorization)) return true
    const cookie = tokenFromCookie(request)
    if (cookie !== undefined && auth.check(`Bearer ${cookie}`)) return true
    const query = tokenFromUrl(request.url)
    return query !== undefined && auth.check(`Bearer ${query}`)
  }

  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      if (loopbackBind && !isLoopbackHostHeader(request.headers.host)) {
        response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('host not allowed\n')
        return
      }
      const url = request.url ?? '/'
      let pathname: string | undefined
      try {
        pathname = decodeURIComponent(new URL(url, 'http://localhost').pathname)
      } catch {
        pathname = undefined
      }
      // UI 插件与页面产物同源，不要求 token（与旧宿主一致）：它只影响壳的静态加载。
      const publicUiPlugin = pathname !== undefined && (pathname === '/ui-plugins' || pathname.startsWith('/ui-plugins/'))
      if (!publicUiPlugin && !authorized(request)) {
        response.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('unauthorized\n')
        return
      }
      // 带 ?token= 的这次请求把 token 落成 cookie：页面自己的子资源不会带查询参数。
      const queryToken = tokenFromUrl(request.url)
      if (queryToken !== undefined && auth !== undefined && auth.check(`Bearer ${queryToken}`)) {
        response.setHeader('set-cookie', tokenCookie(queryToken))
      }
      if (isStateChangingMethod(request.method) && !isSameOriginRequest(request)) {
        response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
        response.end(JSON.stringify({ error: 'cross-site request rejected' }))
        return
      }
      // 壳的重新发现入口：同源 GET /hostd 返回当前 hostd 地址；离线时 503。
      if (url === '/hostd' || url.startsWith('/hostd?')) {
        const upstream = hostdUrl ?? await discoveredHostd(dataHome)
        if (upstream === undefined) {
          response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
          response.end(JSON.stringify({ error: 'host daemon is offline for this home' }))
          return
        }
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ url: upstream }))
        return
      }
      if (url.startsWith('/api/') || url === '/api' || url.startsWith('/ui-plugins')) {
        const upstream = hostdUrl ?? await discoveredHostd(dataHome)
        if (upstream === undefined) {
          response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
          response.end(JSON.stringify({ error: 'host daemon is offline for this home; start new-harness-hostd' }))
          return
        }
        proxyToHostd(upstream, request, response)
        return
      }
      if (request.method === 'GET') {
        // 每次请求现读 supervisor 指针：keep/rollback 后刷新页面就是新/旧 Studio。
        const shell = await resolveShellSource(dataHome)
        if (pathname !== undefined && pathname !== '/' && pathname !== '/index.html'
          && await serveStatic(shell.dir, pathname, response)) return
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' })
        response.end(shell.index)
        return
      }
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('not found\n')
    } catch (error) {
      if (!response.headersSent) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      } else {
        response.end()
      }
    }
  }

  const server = createServer((request, response) => {
    void handler(request, response)
  })
  const port = options.port ?? 4173
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(port, bindHost, () => resolvePromise())
  })
  const address = server.address()
  const actualPort = typeof address === 'object' && address !== null ? address.port : port
  const url = `http://${bindHost}:${actualPort}`
  let sessionId = ''
  if (hostdUrl !== undefined) {
    sessionId = await fetch(`${hostdUrl}/api/status`).then(async (status) => {
      const body = await status.json() as { sessionId?: unknown }
      return typeof body.sessionId === 'string' ? body.sessionId : ''
    }).catch(() => '')
  }
  return {
    url,
    sessionId,
    close: async (): Promise<void> => {
      await new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise())
        server.closeAllConnections()
      })
    },
  }
}

/**
 * 启动 Web 入口。
 *
 * - 有 `<home>/records/daemon.json`（或显式 `hostdUrl`）时只做静态+代理；
 * - 没有时（测试/单进程开发）内嵌一个同实现的 hostd，并把它当作外部宿主对待。
 * @param options - Web 与宿主选项。
 * @returns 运行中的 Web 壳。
 */
export async function startWebHost(options: WebHostOptions = {}): Promise<WebHost> {
  const cwd = options.cwd ?? process.cwd()
  const baseHome = options.home ?? resolveHarnessHome(process.env, cwd)
  const dataHome = profileDataHome(baseHome, options.profile ?? DEFAULT_PROFILE_NAME)
  const discovered = options.hostdUrl ?? await discoveredHostd(dataHome)
  if (discovered !== undefined) return await startWebShell(options)
  const { port: _port, host: _host, hostdUrl: _hostdUrl, ...hostOptions } = options
  const embedded: Hostd = await startHostd({
    ...(hostOptions as HostdOptions),
    port: 0,
    host: '127.0.0.1',
  })
  try {
    const shell = await startWebShell(options, embedded.url)
    return {
      ...shell,
      close: async (): Promise<void> => {
        await shell.close()
        await embedded.close()
      },
    }
  } catch (error) {
    await embedded.close()
    throw error
  }
}
