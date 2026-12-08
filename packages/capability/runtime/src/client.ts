/**
 * capability daemon 的本地客户端：壳通过 HTTP/SSE 连同一个 daemon，不各自
 * 建 host、不写 record。
 *
 * 方法形状与 daemon 一一对应；错误按 host 错误码抛回，壳只按 code 显示。
 * 事件流用 SSE，断线由调用方决定是否重连——客户端不偷偷重试。
 *
 * @module @new-harness/capability-runtime/client
 */

import { CapabilityHostError } from './errors.ts'
import type { HostErrorCode } from './errors.ts'
import type {
  ActivationFilter,
  ActivationRecord,
  CapabilityAction,
  SettlementRow,
} from './events.ts'
import type {
  AttachResult,
  CancelRequest,
  CapabilityDaemonState,
  DetachResult,
  PreviewRequest,
} from './daemon.ts'
import type { GestureKind, GestureToken } from './gesture.ts'

/** 能力目录里的一条动作，供壳呈现“能做什么”。 */
export interface CapabilityCatalogAction {
  /** 动作 id。 */
  readonly id: string
  /** 动作标题。 */
  readonly title: string
  /** 动作说明。 */
  readonly description: string
  /** 动作输入 schema。 */
  readonly input: Record<string, unknown>
  /** 确认方式。 */
  readonly confirmation: string
  /** 副作用声明。 */
  readonly effects: readonly string[]
  /** 投影声明；没有时省略。 */
  readonly projection?: { readonly surfaceId: string; readonly params: Record<string, string>; readonly trigger: string }
}

/** 能力目录里的一条能力。 */
export interface CapabilityCatalogEntry {
  /** 能力包 id。 */
  readonly id: string
  /** 内容身份。 */
  readonly packageHash: string
  /** 标题。 */
  readonly title: string
  /** 说明。 */
  readonly description: string
  /** 动作。 */
  readonly actions: readonly CapabilityCatalogAction[]
  /** 表面声明。 */
  readonly surfaces: readonly { readonly id: string; readonly title: string; readonly kind: string; readonly actions: readonly string[]; readonly entry: Record<string, unknown> }[]
}

/** 一次状态快照：daemon 事实加上能力目录。 */
export interface CapabilityClientState extends CapabilityDaemonState {
  /** 当前可用的能力目录。 */
  readonly catalog: readonly CapabilityCatalogEntry[]
}

/** 一次手势签发请求。 */
export interface GestureRequest {
  /** 手势种类。 */
  readonly kind: GestureKind
  /** 手势所在 record id。 */
  readonly recordId: string
  /** 目标激活 id。 */
  readonly activationId: string
  /** confirm 时的动作 id。 */
  readonly actionId?: string
  /** confirm 时的动作参数。 */
  readonly args?: Record<string, unknown>
  /** confirm 时运行时签发的 pending 确认 token。 */
  readonly promptToken?: string
}

/** 宿主自我描述；用于连接或 SSE 断开后的重新发现。 */
export interface DaemonInfo {
  /** 宿主进程 id。 */
  readonly pid: number
  /** 宿主地址（可直接连）。 */
  readonly url: string
  /** 运行时数据根。 */
  readonly home: string
  /** 启动时间（毫秒）。 */
  readonly startedAt: number
  /** capability record 当前事件数。 */
  readonly recordSeq: number
}

/** 一次能力动作的回执。 */
export interface CapabilityActionReceipt {
  /** 回执状态。 */
  readonly status: 'done' | 'denied' | 'failed' | 'confirmation_required'
  /** 动作回执正文；没有时省略。 */
  readonly receipt?: string
  /** 动作结果；没有时省略。 */
  readonly result?: unknown
  /** 新状态版本；没有写状态时省略。 */
  readonly stateVersion?: number
  /** 失败分类。 */
  readonly error?: { readonly code: string; readonly message: string }
  /** 需要确认时的凭据。 */
  readonly confirmation?: { readonly token: string; readonly message: string; readonly expiresAt: number }
  /** 动作声明的投影。 */
  readonly projection?: { readonly surfaceId: string; readonly params: Record<string, unknown> }
}

/** 一次意图路由结果。 */
export type CapabilityIntent =
  | { readonly kind: 'act'; readonly action: string; readonly args: Record<string, unknown> }
  | { readonly kind: 'pass' }
  | { readonly kind: 'clarify'; readonly question: string }
  | { readonly kind: 'unsupported'; readonly closest: readonly string[] }

/** 客户端选项。 */
export interface CapabilityClientOptions {
  /** daemon 的本地 API 根地址，例如 `http://127.0.0.1:4173`。 */
  readonly url: string
  /** 可选的 Bearer token。 */
  readonly token?: string
}

/** daemon 的本地客户端。 */
export interface CapabilityDaemonClient {
  /** daemon 地址。 */
  readonly url: string
  /** 壳接入。 */
  attach(request: { readonly holderId: string }): Promise<AttachResult>
  /** 壳离开。 */
  detach(request: { readonly holderId: string; readonly reason?: string }): Promise<DetachResult>
  /** 发起一次 preview。 */
  preview(request: PreviewRequest): Promise<ActivationRecord>
  /**
   * 签发一次用户手势凭证（keep/confirm 的唯一入口）。
   * @param request - 手势种类、record、激活与（confirm 时）动作、参数、pending token。
   * @returns 已签发的手势凭证。
   */
  gesture(request: GestureRequest): Promise<GestureToken>
  /**
   * 保留一条 live preview；必须带用户在 hostd 签发的手势 token。
   * @param request - 激活 id 与手势 token。
   * @returns 保留后的激活。
   */
  keep(request: { readonly id: string; readonly token: string }): Promise<ActivationRecord>
  /** 取消一条 live preview。 */
  cancel(request: CancelRequest): Promise<ActivationRecord>
  /** 结算到期租约。 */
  sweep(): Promise<readonly SettlementRow[]>
  /** 取一条激活记录。 */
  get(id: string): Promise<ActivationRecord | undefined>
  /** 当前 active 激活。 */
  active(filter?: ActivationFilter): Promise<readonly ActivationRecord[]>
  /** 当前活着的 preview 租约。 */
  previews(filter?: ActivationFilter): Promise<readonly ActivationRecord[]>
  /** 全部激活历史。 */
  history(): Promise<readonly ActivationRecord[]>
  /** 已记录的能力动作事实。 */
  actions(): Promise<readonly CapabilityAction[]>
  /** 到期结束的结算结果。 */
  expired(): Promise<readonly SettlementRow[]>
  /** 全部结算结果。 */
  settlements(): Promise<readonly SettlementRow[]>
  /**
   * 一次取全部事实。
   * @param recordId - 只取这个 record 上的 conversation 激活；省略时取全部。
   * @returns 快照。
   */
  state(recordId?: string): Promise<CapabilityClientState>
  /**
   * 在一个激活上执行能力动作；preview 激活的写由宿主隔到它自己的命名空间。
   * @param actionId - 动作 id。
   * @param args - 动作参数。
   * @param activationId - 动作所属激活 id。
   * @returns 动作回执。
   */
  invoke(actionId: string, args: Record<string, unknown>, activationId: string): Promise<CapabilityActionReceipt>
  /**
   * 让 daemon 把一条消息路由到能力动作（需要模型）。
   * @param message - 用户消息。
   * @param context - 最近的对话上下文。
   * @returns 路由结果。
   */
  resolve(message: string, context?: string): Promise<CapabilityIntent>
  /**
   * 用确认通道执行一次需要确认的动作；必须带确认手势 token。
   * @param request - 手势 token；附带 activationId 时必须与 token 绑定一致。
   * @returns 动作回执。
   */
  confirm(request: { readonly token: string; readonly activationId?: string }): Promise<CapabilityActionReceipt>
  /**
   * 刷新一个 holder 的心跳（浏览器壳没有 pid，靠心跳让宿主知道它还活着）。
   * @param request - holder id。
   * @returns 宿主时间。
   */
  heartbeat(request: { readonly holderId: string }): Promise<{ readonly holderId: string; readonly serverTime: number }>
  /**
   * 读宿主自我描述（地址/pid/record 位置）；用于连接或 SSE 断开后的重新发现。
   * @returns 宿主信息。
   */
  info(): Promise<DaemonInfo>
  /**
   * 订阅 daemon 推送的 record 事件；返回取消订阅函数。
   *
   * 断线是事实：交给 `onError` 处理，客户端不偷偷重连，也不静默吞掉。
   * @param listener - 每收到一条事件调用一次。
   * @param onError - 事件流断开或解析失败时调用。
   * @returns 取消订阅。
   */
  events(
    listener: (event: { readonly seq: number; readonly time: number; readonly type: string; readonly data: unknown }) => void,
    onError: (error: Error) => void,
  ): () => void
}

/** 一次 HTTP 调用的结果。 */
interface CallResult {
  readonly status: number
  readonly body: unknown
}

/**
 * 把 HTTP 响应体里的 `error` 还原成 host 错误。
 * @param status - HTTP 状态。
 * @param body - 响应体。
 * @returns 要抛出的错误。
 */
function errorOf(status: number, body: unknown): CapabilityHostError {
  const error = typeof body === 'object' && body !== null
    ? (body as { error?: { code?: unknown; message?: unknown } }).error
    : undefined
  const code = typeof error?.code === 'string' ? error.code as HostErrorCode : 'daemon-unavailable'
  const message = typeof error?.message === 'string' ? error.message : `capability daemon responded with HTTP ${status}`
  return new CapabilityHostError(code, message)
}

/**
 * 连上一个已经运行的 capability daemon。
 *
 * 这是连接，不是创建：daemon 由拥有该 home 的宿主进程管理；没有 daemon 时本
 * 客户端在这里明确失败，不会在壳里偷偷起第二个写者。
 * @param options - 地址与可选 token。
 * @returns 客户端。
 */
export function connectCapabilityDaemon(options: CapabilityClientOptions): CapabilityDaemonClient {
  const base = options.url.replace(/\/$/, '')
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`

  /**
   * 发一次请求。
   * @param path - 相对 `/api/capability` 的路径。
   * @param init - 方法、请求体与查询串。
   * @returns 状态与 JSON 体。
   */
  const call = async (
    path: string,
    init: { readonly method?: string; readonly body?: unknown; readonly query?: Record<string, string | number | undefined> } = {},
  ): Promise<CallResult> => {
    const query = new URLSearchParams()
    for (const [key, value] of Object.entries(init.query ?? {})) {
      if (value !== undefined) query.set(key, String(value))
    }
    const suffix = query.size === 0 ? '' : `?${query.toString()}`
    let response: Response
    try {
      response = await fetch(`${base}/api/capability/${path}${suffix}`, {
        method: init.method ?? 'GET',
        headers,
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      })
    } catch (error) {
      throw new CapabilityHostError('daemon-unavailable', `capability daemon at ${base} is unreachable: ${error instanceof Error ? error.message : String(error)}`)
    }
    const text = await response.text()
    let body: unknown
    try {
      body = text === '' ? undefined : JSON.parse(text)
    } catch {
      throw new CapabilityHostError('daemon-unavailable', `capability daemon at ${base} returned non-JSON (HTTP ${response.status})`)
    }
    if (!response.ok) throw errorOf(response.status, body)
    return { status: response.status, body }
  }

  /**
   * 读一个字段。
   * @param body - 响应体。
   * @param key - 字段名。
   * @returns 字段值。
   */
  const fieldOf = (body: unknown, key: string): unknown => (typeof body === 'object' && body !== null
    ? (body as Record<string, unknown>)[key]
    : undefined)

  return {
    url: base,
    attach: async (request) => {
      const body = await call('attach', { method: 'POST', body: request })
      return body.body as AttachResult
    },
    detach: async (request) => {
      const body = await call('detach', { method: 'POST', body: request })
      return body.body as DetachResult
    },
    preview: async (request) => {
      const body = await call('preview', { method: 'POST', body: request })
      return fieldOf(body.body, 'activation') as ActivationRecord
    },
    gesture: async (request) => {
      const body = await call('gesture', { method: 'POST', body: request })
      return fieldOf(body.body, 'gesture') as GestureToken
    },
    keep: async (request) => {
      const body = await call('keep', { method: 'POST', body: { id: request.id, token: request.token } })
      return fieldOf(body.body, 'activation') as ActivationRecord
    },
    cancel: async (request) => {
      const body = await call('cancel', { method: 'POST', body: request })
      return fieldOf(body.body, 'activation') as ActivationRecord
    },
    sweep: async () => {
      const body = await call('sweep', { method: 'POST', body: {} })
      return fieldOf(body.body, 'settlements') as readonly SettlementRow[]
    },
    get: async (id) => {
      const body = await call(`activation/${encodeURIComponent(id)}`)
      return fieldOf(body.body, 'activation') as ActivationRecord | undefined
    },
    active: async (filter) => {
      const body = await call('active', { query: { ...filter } })
      return fieldOf(body.body, 'active') as readonly ActivationRecord[]
    },
    previews: async (filter) => {
      const body = await call('previews', { query: { ...filter } })
      return fieldOf(body.body, 'previews') as readonly ActivationRecord[]
    },
    history: async () => {
      const body = await call('history')
      return fieldOf(body.body, 'history') as readonly ActivationRecord[]
    },
    actions: async () => {
      const body = await call('actions')
      return fieldOf(body.body, 'actions') as readonly CapabilityAction[]
    },
    expired: async () => {
      const body = await call('expired')
      return fieldOf(body.body, 'expired') as readonly SettlementRow[]
    },
    settlements: async () => {
      const body = await call('settlements')
      return fieldOf(body.body, 'settlements') as readonly SettlementRow[]
    },
    state: async (recordId) => {
      const body = await call('state', { query: recordId === undefined ? undefined : { recordId } })
      return body.body as CapabilityClientState
    },
    invoke: async (actionId, args, activationId) => {
      const body = await call('invoke', { method: 'POST', body: { actionId, args, activationId } })
      return fieldOf(body.body, 'receipt') as CapabilityActionReceipt
    },
    resolve: async (message, context) => {
      const body = await call('resolve', { method: 'POST', body: { message, ...(context === undefined ? {} : { context }) } })
      return fieldOf(body.body, 'intent') as CapabilityIntent
    },
    confirm: async (request) => {
      const body = await call('confirm', {
        method: 'POST',
        body: { token: request.token, ...(request.activationId === undefined ? {} : { activationId: request.activationId }) },
      })
      return fieldOf(body.body, 'receipt') as CapabilityActionReceipt
    },
    heartbeat: async (request) => {
      const body = await call('heartbeat', { method: 'POST', body: request })
      return body.body as { holderId: string; serverTime: number }
    },
    info: async () => {
      const body = await call('hostd')
      return body.body as DaemonInfo
    },
    events: (listener, onError) => {
      const controller = new AbortController()
      const stream = async (): Promise<void> => {
        const response = await fetch(`${base}/api/capability/events`, {
          headers: options.token === undefined ? {} : { authorization: `Bearer ${options.token}` },
          signal: controller.signal,
        })
        if (!response.ok || response.body === null) {
          throw errorOf(response.status, await response.text().catch(() => undefined))
        }
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        for (;;) {
          const { value, done } = await reader.read()
          if (done) return
          buffer += decoder.decode(value, { stream: true })
          let boundary = buffer.indexOf('\n\n')
          while (boundary >= 0) {
            const chunk = buffer.slice(0, boundary)
            buffer = buffer.slice(boundary + 2)
            const line = chunk.split('\n').find((entry) => entry.startsWith('data:'))
            if (line !== undefined) {
              const payload = line.slice('data:'.length).trim()
              if (payload !== '') listener(JSON.parse(payload) as { seq: number; time: number; type: string; data: unknown })
            }
            boundary = buffer.indexOf('\n\n')
          }
        }
      }
      // 断线是事实，交给调用方处理；不在这里偷偷重连，也不静默吞掉。
      void stream().catch((error: unknown) => {
        // 主动取消订阅不算断线；只有真的断开才交给 onError。
        if (controller.signal.aborted) return
        onError(error instanceof Error ? error : new Error(String(error)))
      })
      return () => {
        controller.abort()
      }
    },
  }
}
