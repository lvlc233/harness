/**
 * 可选 Bearer token 鉴权：没配置 token 时返回 undefined，宿主据此保持开放。
 *
 * 只负责比较，不读请求、不管路由；Web host 自己决定哪些路径受保护。
 * 比较用 `timingSafeEqual`，长度不同直接失败。
 *
 * @module @new-harness/auth
 */

import { timingSafeEqual } from 'node:crypto'

/** `createTokenAuth()` 的选项。 */
export interface TokenAuthOptions {
  /** 显式 token；缺省读环境变量。 */
  readonly token?: string
  /** 环境变量名；默认 `HARNESS_WEB_TOKEN`。 */
  readonly env?: string
}

/** 一个已启用的 token 校验器。 */
export interface TokenAuth {
  /** 常量时间检查一个 `Authorization` 头。 */
  check(header: string | undefined): boolean
}

/** 默认环境变量名。 */
const DEFAULT_ENV = 'HARNESS_WEB_TOKEN'

/**
 * 创建 token 校验器。
 * @param options - token 或环境变量名。
 * @returns 校验器；没有配置 token 时为 undefined。
 */
export function createTokenAuth(options: TokenAuthOptions = {}): TokenAuth | undefined {
  const token = (options.token ?? process.env[options.env ?? DEFAULT_ENV])?.trim()
  if (token === undefined || token.length === 0) return undefined
  const expected = Buffer.from(token, 'utf8')
  return {
    check(header: string | undefined): boolean {
      if (typeof header !== 'string') return false
      const match = /^Bearer\s+(.+)$/i.exec(header.trim())
      if (match === null) return false
      const actual = Buffer.from(match[1]!, 'utf8')
      if (actual.length !== expected.length) return false
      return timingSafeEqual(actual, expected)
    },
  }
}

/**
 * 从 URL 查询字符串里读取 token，供页面初次加载使用。
 * @param url - 请求 URL。
 * @returns token；没有时为 undefined。
 */
export function tokenFromUrl(url: string | undefined): string | undefined {
  if (url === undefined) return undefined
  try {
    const value = new URL(url, 'http://localhost').searchParams.get('token')
    return value === null || value.length === 0 ? undefined : value
  } catch {
    return undefined
  }
}
