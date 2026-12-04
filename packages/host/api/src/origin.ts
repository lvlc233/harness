/**
 * 浏览器跨站写请求的判定，以及 loopback 部署的 Host allowlist。
 *
 * 浏览器发起的跨站请求一定会带上 `Origin` 或 `Sec-Fetch-Site` 之一，curl、
 * SDK 与本地脚本两个都没有。所以规则是「带了就校验，没带就放行」：拒绝「没有
 * 头就拦」会把所有非浏览器客户端一起挡掉，而拦不住伪造头部的本机进程——那不是
 * 这层要解决的问题（那需要 token）。
 *
 * 但同源比对挡不住 DNS rebinding：恶意页从 `evil.com` 加载后把域名指到
 * 127.0.0.1，浏览器发 `Host: evil.com` + `Origin: http://evil.com`，两边仍然
 * 相等。默认不配 token 时，唯一能区分「用户自己打开的页面」与 rebinding 页面的
 * 信息是 Host 头，所以 loopback 部署还要再收一层：只接受 loopback 名字的 Host。
 *
 * @module @new-harness/host-api/origin
 */

import type { IncomingMessage } from 'node:http'

/** loopback 允许的 Host 名（去掉端口后）；IPv6 两种写法都收。 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/**
 * 读取单值请求头。
 * @param request - 请求。
 * @param name - 小写头名。
 * @returns 头值；缺席或为数组时取第一个。
 */
function header(request: IncomingMessage, name: string): string | undefined {
  const raw = request.headers[name]
  if (typeof raw === 'string') return raw.length === 0 ? undefined : raw
  if (Array.isArray(raw)) return raw[0]
  return undefined
}

/**
 * 判断一个 Host 头是否指向本机 loopback。
 *
 * 只认 `127.0.0.1`、`localhost`、`[::1]`（大小写不敏感，忽略端口与结尾的点）。
 * 用 URL 解析而不是字符串切分：`[::1]:8080` 与畸形的 `Host` 都要有确定结果。
 * @param host - `Host` 头原文；可能带端口。
 * @returns 是 loopback 名字时为 true。
 */
export function isLoopbackHostHeader(host: string | undefined): boolean {
  if (host === undefined || host.length === 0) return false
  let hostname: string
  try {
    hostname = new URL(`http://${host}`).hostname.toLowerCase()
  } catch {
    return false
  }
  // 完全限定写法 `localhost.` 与 `localhost` 等价。
  if (hostname.endsWith('.')) hostname = hostname.slice(0, -1)
  const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
  return LOOPBACK_HOSTS.has(hostname) || bare === '::1'
}

/**
 * 判断一个监听地址是否 loopback。
 *
 * 与 {@link isLoopbackHostHeader} 的区别：这里收的是 `listen()` 的地址原文，
 * 裸 IPv6 写法（`::1`）合法，不需要方括号。
 * @param host - 监听地址。
 * @returns 是 loopback 地址时为 true。
 */
export function isLoopbackBindHost(host: string): boolean {
  const bare = host.trim().toLowerCase().replace(/^\[|\]$/g, '')
  return LOOPBACK_HOSTS.has(bare) || bare === '::1'
}

/**
 * 判断一个请求是否来自同源（或非浏览器客户端）。
 * @param request - 请求。
 * @returns false 表示应当按跨站拒绝。
 */
export function isSameOriginRequest(request: IncomingMessage): boolean {
  const site = header(request, 'sec-fetch-site')
  // 浏览器自己会报站点关系：same-origin / none（直接导航、书签）之外都不可信。
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return false
  const origin = header(request, 'origin')
  // 没有 Origin：不是浏览器发起的（curl/SDK），交由鉴权层处理。
  if (origin === undefined) return true
  // sandbox iframe、file:// 等不透明来源。
  if (origin === 'null') return false
  const host = header(request, 'host')
  if (host === undefined) return false
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  return parsed.host.toLowerCase() === host.toLowerCase()
}

/**
 * 该方法是否改变状态（需要跨站判定）。
 * @param method - HTTP 方法。
 * @returns 非读方法时为 true。
 */
export function isStateChangingMethod(method: string | undefined): boolean {
  return method !== undefined && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS'
}
