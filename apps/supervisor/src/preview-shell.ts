/**
 * preview-shell：稳定的候选壳静态服务器，代码属于 supervisor 的稳定根，不来自 artifact。
 *
 * 两种模式：
 *
 * - `read-only`（Studio B）：只伺服候选 dist，并把 `/api/*` 反向代理到 current
 *   hostd；deny-by-default —— 非 GET/HEAD、或路径不在只读白名单里，一律
 *   `403 preview-read-only`。页面脚本拿不到任何 token。
 * - `read-write`（A 世界候选）：伺服候选 artifact 的壳，并把读写请求代理到候选
 *   hostd；候选 hostd 在候选 home 上，写只落在候选 world。
 *
 * 静态资源按 `/shell/studio/` 前缀伺服，同时兼容根路径（真实 Studio 产物里的
 * 绝对 `/assets/...`）。越界路径直接 404，不跳目录。
 *
 * @module @new-harness/supervisor/preview-shell
 */

import { createServer, request as httpRequest } from 'node:http'
import type { ClientRequest, IncomingMessage, Server, ServerResponse } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { extname, join, relative, resolve, sep } from 'node:path'

/** 预览模式。 */
export type PreviewMode = 'read-only' | 'read-write'

/** 只读白名单里的精确路径。 */
const READ_ONLY_EXACT = new Set([
  '/api/status',
  '/api/profile',
  '/api/hostd',
  '/api/capability/state',
  '/api/capability/history',
  '/api/capability/active',
  '/api/capability/previews',
  '/api/capability/expired',
  '/api/capability/settlements',
  '/api/capability/actions',
])

/** 只读白名单里的路径前缀。 */
const READ_ONLY_PREFIX = ['/api/capability/activation/', '/ui-plugins']

/** 静态文件的 content-type。 */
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

/** 启动选项。 */
export interface PreviewShellOptions {
  /** 候选壳的 dist 根目录（artifact 的 shell 目录）。 */
  readonly shellDir: string
  /** 入口文件（相对 shellDir）；SPA 回落用它。 */
  readonly entry: string
  /** 反向代理目标的 hostd 根地址。 */
  readonly hostdUrl: string
  /** 模式。 */
  readonly mode: PreviewMode
  /** 监听端口。 */
  readonly port: number
  /** 可选 hostd token；设置时剥掉页面自带的 Authorization 并注入它。 */
  readonly hostdToken?: string
  /** 时钟；缺省 Date.now。 */
  readonly now?: () => number
}

/** 一个运行中的 preview-shell。 */
export interface PreviewShell {
  /** 访问地址。 */
  readonly url: string
  /** 监听端口。 */
  readonly port: number
  /** 模式。 */
  readonly mode: PreviewMode
  /** 关闭监听。 */
  close(): Promise<void>
}

/**
 * 发一个 JSON 响应。
 * @param response - 响应。
 * @param status - HTTP 状态。
 * @param payload - JSON 体。
 */
function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.byteLength })
  response.end(body)
}

/**
 * 判断一个请求在只读模式下是否允许。
 *
 * deny-by-default：方法必须 GET/HEAD，路径必须命中精确白名单或前缀白名单。
 * @param method - HTTP 方法。
 * @param pathname - 已解码路径。
 * @returns 允许时为 true。
 */
function readOnlyAllowed(method: string, pathname: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false
  if (READ_ONLY_EXACT.has(pathname)) return true
  return READ_ONLY_PREFIX.some((prefix) => pathname.startsWith(prefix))
}

/**
 * 把 `/api/*` 请求代理到 hostd。
 * @param upstreamUrl - hostd 根地址。
 * @param request - 请求。
 * @param response - 响应。
 * @param token - 可选 hostd token。
 */
function proxyToHostd(upstreamUrl: string, request: IncomingMessage, response: ServerResponse, token: string | undefined): void {
  const upstream = new URL(upstreamUrl)
  const headers: Record<string, string | string[] | undefined> = { ...request.headers }
  delete headers.origin
  delete headers.referer
  if (token !== undefined) headers.authorization = `Bearer ${token}`
  else delete headers.authorization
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
    sendJson(response, 502, { error: { code: 'hostd-unreachable', message: `preview-shell cannot reach hostd: ${error.message}` } })
  })
  request.on('aborted', () => proxy.destroy())
  response.on('close', () => proxy.destroy())
  request.pipe(proxy)
}

/**
 * 伺服一个静态文件；越界与缺失返回 false。
 * @param shellDir - dist 根目录。
 * @param relativePath - 已解码相对路径（不带前导 `/`）。
 * @param response - 响应。
 * @returns 已写出响应时为 true。
 */
async function serveFile(shellDir: string, relativePath: string, response: ServerResponse): Promise<boolean> {
  const root = resolve(shellDir)
  const target = resolve(root, `.${sep}${relativePath}`)
  const rel = relative(root, target)
  if (rel === '..' || rel.startsWith(`..${sep}`) || resolve(root, rel) !== target) return false
  const info = await stat(target).catch(() => undefined)
  if (info === undefined || !info.isFile()) return false
  const body = await readFile(target)
  response.writeHead(200, {
    'content-type': CONTENT_TYPES[extname(target)] ?? 'application/octet-stream',
    'content-length': body.byteLength,
    'cache-control': 'no-cache',
  })
  response.end(body)
  return true
}

/**
 * 启动 preview-shell。
 * @param options - dist、hostd、模式与端口。
 * @returns 运行中的 preview-shell。
 */
export async function startPreviewShell(options: PreviewShellOptions): Promise<PreviewShell> {
  const shellDir = resolve(options.shellDir)
  const info = await stat(join(shellDir, options.entry)).catch(() => undefined)
  if (info === undefined || !info.isFile()) {
    throw new Error(`preview-shell shell dist ${shellDir} has no entry ${options.entry}`)
  }
  const entryText = await readFile(join(shellDir, options.entry), 'utf8')
  const url = `http://127.0.0.1:${options.port}`

  /**
   * 请求处理。
   * @param request - 请求。
   * @param response - 响应。
   */
  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname)
      if (pathname === '/shell-health') {
        sendJson(response, 200, { ok: true, mode: options.mode, shellDir })
        return
      }
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        if (options.mode === 'read-only' && !readOnlyAllowed(request.method ?? 'GET', pathname)) {
          sendJson(response, 403, {
            error: {
              code: 'preview-read-only',
              message: 'this is a read-only shell preview; writes are refused by the preview-shell',
            },
          })
          return
        }
        proxyToHostd(options.hostdUrl, request, response, options.hostdToken)
        return
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        sendJson(response, 405, { error: { code: 'method-not-allowed', message: 'preview-shell only serves GET' } })
        return
      }
      const relativePath = pathname.startsWith('/shell/studio')
        ? pathname.slice('/shell/studio'.length).replace(/^\//, '')
        : pathname.replace(/^\//, '')
      if (relativePath !== '' && relativePath !== 'index.html' && await serveFile(shellDir, relativePath, response)) return
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' })
      response.end(entryText)
    } catch (error) {
      if (!response.headersSent) {
        sendJson(response, 500, { error: { code: 'preview-shell-failed', message: error instanceof Error ? error.message : String(error) } })
      } else {
        response.end()
      }
    }
  }

  const server: Server = createServer((request, response) => {
    void handler(request, response)
  })
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(options.port, '127.0.0.1', () => resolvePromise())
  })
  let closed = false
  return {
    url,
    port: options.port,
    mode: options.mode,
    close: async () => {
      if (closed) return
      closed = true
      await new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise())
        server.closeAllConnections()
      })
    },
  }
}
