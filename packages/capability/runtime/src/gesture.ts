/**
 * 用户手势凭证（gesture token）：keep 与 confirm 只认一次性 token。
 *
 * token 由 hostd 在收到明确的用户请求时签发，绑定 recordId + activationId +
 * actionId + args hash + 过期时间；存在宿主进程内存里，一次性、重启失效。审批
 * flag（`--yes`）与 HTTP body 里的 actor 都不能签发或替代 token。
 *
 * 绑定校验是所有拒绝的唯一入口：换 activation、换 action、换 args、换 record、
 * 过期、重放都是明确错误码，不猜、不放宽。
 *
 * @module @new-harness/capability-runtime/gesture
 */

import { createHash, randomUUID } from 'node:crypto'
import type { ActivationActor } from './events.ts'
import { CapabilityHostError } from './errors.ts'

/** 手势种类：保留一次试用，或确认一次破坏性动作。 */
export type GestureKind = 'keep' | 'confirm'

/** 一次用户手势绑定的全部事实。 */
export interface GestureBinding {
  /** 手势种类。 */
  readonly kind: GestureKind
  /** 做手势的主体；只有 user 能签发手势。 */
  readonly actor: ActivationActor
  /** 手势发生的 record id。 */
  readonly recordId: string
  /** 手势指向的激活 id。 */
  readonly activationId: string
  /** confirm 时的动作 id；keep 时省略。 */
  readonly actionId?: string
  /** confirm 时动作参数的 canonical JSON 哈希；keep 时省略。 */
  readonly argsHash?: string
  /** confirm 时运行时确认 token（pending 动作凭据）；keep 时省略。 */
  readonly promptToken?: string
}

/** 一张已签发的手势凭证。 */
export interface GestureToken extends GestureBinding {
  /** 凭证原文；调用方只把它原样带回来。 */
  readonly token: string
  /** 签发时间（毫秒）。 */
  readonly issuedAt: number
  /** 过期时间（毫秒）。 */
  readonly expiresAt: number
}

/** 消费 token 时要核对的期望值；没给的字段不校验。 */
export interface GestureExpectation {
  /** 期望的手势种类。 */
  readonly kind: GestureKind
  /** 期望的 record id。 */
  readonly recordId?: string
  /** 期望的激活 id。 */
  readonly activationId?: string
  /** 期望的动作 id。 */
  readonly actionId?: string
  /** 期望的参数哈希。 */
  readonly argsHash?: string
}

/** 手势凭证存储。 */
export interface GestureStore {
  /**
   * 签发一张凭证；绑定字段原样保存，token 与时间由存储生成。
   * @param binding - 绑定事实。
   * @returns 已签发的凭证。
   */
  issue(binding: GestureBinding): GestureToken
  /**
   * 消费一张凭证：校验绑定后删除，返回凭证。一次性，失败不放宽。
   * @param token - 凭证原文。
   * @param expectation - 期望绑定的字段。
   * @returns 已消费的凭证。
   */
  consume(token: string, expectation: GestureExpectation): GestureToken
  /**
   * 查看一张凭证而不消费；用于在真正执行前核对绑定。
   * @param token - 凭证原文。
   * @returns 凭证；不存在时 undefined（过期会被删除）。
   */
  peek(token: string): GestureToken | undefined
  /** 当前未消费的凭证数量；只用于观测。 */
  size(): number
  /** 清空全部凭证；宿主关闭时调用。 */
  clear(): void
}

/** 默认凭证有效期：2 分钟。 */
export const DEFAULT_GESTURE_TTL_MS = 120_000

/**
 * 把值序列化成 canonical JSON：对象键按字典序，数组保序。
 *
 * 同一个动作参数无论键顺序如何都得到同一个哈希；不支持的值直接报错，不写
 * `[object Object]` 之类会被撞上的伪值。
 * @param value - 任意 JSON 值。
 * @returns canonical JSON 文本。
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonicalJson does not support non-finite numbers')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`
  }
  throw new Error(`canonicalJson does not support ${typeof value}`)
}

/**
 * 算一组动作参数的哈希。
 * @param args - 动作参数。
 * @returns sha256 十六进制。
 */
export function argsHashOf(args: unknown): string {
  return createHash('sha256').update(canonicalJson(args)).digest('hex')
}

/** 手势存储选项。 */
export interface GestureStoreOptions {
  /** 时钟；缺省 Date.now。测试用它把过期定死。 */
  readonly now?: () => number
  /** 凭证有效期（毫秒）；缺省 {@link DEFAULT_GESTURE_TTL_MS}。 */
  readonly ttlMs?: number
}

/**
 * 创建内存手势凭证存储。
 *
 * 只有一张表：token → 绑定 + 过期时间。没有持久化、没有第二份状态，宿主重启
 * 后旧 token 一律无效。
 * @param options - 时钟与有效期。
 * @returns 存储。
 */
export function createGestureStore(options: GestureStoreOptions = {}): GestureStore {
  const now = options.now ?? Date.now
  const ttlMs = options.ttlMs ?? DEFAULT_GESTURE_TTL_MS
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error('gesture ttlMs must be a positive number')
  const tokens = new Map<string, GestureToken>()

  /**
   * 取一张仍有效的凭证；过期即删除。
   * @param token - 凭证原文。
   * @returns 凭证；不存在或已过期时为 undefined。
   */
  const live = (token: string): GestureToken | undefined => {
    const found = tokens.get(token)
    if (found === undefined) return undefined
    if (found.expiresAt <= now()) {
      tokens.delete(token)
      throw new CapabilityHostError('gesture-expired', 'this gesture token has expired; ask the user again')
    }
    return found
  }

  return {
    issue: (binding) => {
      if (binding.recordId === '' || binding.activationId === '') {
        throw new CapabilityHostError('invalid-request', 'a gesture binding needs recordId and activationId')
      }
      // 只有用户手势能签发凭证；agent 与审批 flag 都走不到这里。
      if (binding.actor !== 'user') {
        throw new CapabilityHostError('keep-requires-user', 'only a user gesture can be signed by the host')
      }
      if (binding.kind === 'confirm') {
        if (binding.actionId === undefined || binding.actionId === '' || binding.argsHash === undefined) {
          throw new CapabilityHostError('invalid-request', 'a confirm gesture needs actionId and argsHash')
        }
      }
      const issuedAt = now()
      const issued: GestureToken = {
        ...binding,
        token: randomUUID(),
        issuedAt,
        expiresAt: issuedAt + ttlMs,
      }
      tokens.set(issued.token, issued)
      return issued
    },
    consume: (token, expectation) => {
      const found = live(token)
      if (found === undefined) {
        throw new CapabilityHostError('gesture-required', 'this action needs a fresh user gesture token issued by the host')
      }
      if (found.kind !== expectation.kind) {
        throw new CapabilityHostError('gesture-kind-mismatch', `this token is for ${found.kind}, not ${expectation.kind}`)
      }
      if (expectation.recordId !== undefined && found.recordId !== expectation.recordId) {
        throw new CapabilityHostError('gesture-record-mismatch', 'this token was issued for a different record')
      }
      if (expectation.activationId !== undefined && found.activationId !== expectation.activationId) {
        throw new CapabilityHostError(
          'gesture-activation-mismatch',
          'this token was issued for a different activation; a gesture cannot be reused across activations',
        )
      }
      if (expectation.actionId !== undefined && found.actionId !== expectation.actionId) {
        throw new CapabilityHostError('gesture-action-mismatch', 'this token was issued for a different action')
      }
      if (expectation.argsHash !== undefined && found.argsHash !== expectation.argsHash) {
        throw new CapabilityHostError('gesture-args-mismatch', 'this token was issued for different action arguments')
      }
      tokens.delete(token)
      return found
    },
    peek: (token) => live(token),
    size: () => tokens.size,
    clear: () => {
      tokens.clear()
    },
  }
}
