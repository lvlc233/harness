/**
 * Atelier 请求入口检查：loopback Host、浏览器同源、JSON 写请求。
 *
 * 独立成纯函数，host 与测试共用；不依赖 server 启动。
 */
import type { IncomingMessage } from 'node:http'
import { isLoopbackHostHeader, isSameOriginRequest, isStateChangingMethod } from '@new-harness/host-api'

/** 检查结果。 */
export type GuardResult = { readonly ok: true } | { readonly ok: false; readonly status: 403 | 415; readonly error: string }

/**
 * 判断一个请求能否进入 atelier API。
 * @param request - Node 请求。
 * @returns 允许或拒绝。
 */
export function guardRequest(request: IncomingMessage): GuardResult {
  if (!isLoopbackHostHeader(request.headers.host)) {
    return { ok: false, status: 403, error: 'forbidden host' }
  }
  if (isStateChangingMethod(request.method) && !isSameOriginRequest(request)) {
    return { ok: false, status: 403, error: 'cross-site request rejected' }
  }
  if (isStateChangingMethod(request.method)) {
    // DELETE 可以没有 body；只有带 body 的写方法才要求 JSON。
    if (request.method !== 'DELETE') {
      const type = request.headers['content-type']?.split(';')[0].trim()
      if (type !== 'application/json') {
        return { ok: false, status: 415, error: 'content-type must be application/json' }
      }
    }
  }
  return { ok: true }
}
