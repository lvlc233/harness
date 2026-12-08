/**
 * 能力激活的 HTTP 客户端：把 host 的租约、结算与动作回执读成壳可以显示的事实。
 *
 * 这个模块不持有状态：preview/keep/cancel 都是请求，host 回什么就显示什么；
 * 失败保留 host 的错误码与原文，界面按原文显示，不补默认值、不猜成功。
 *
 * 壳的身份（holderId）存在 sessionStorage：同一标签页刷新复用同一个，新开标签页
 * 就是新壳。刷新时上一个页面实例可能还挂在 host 上，`attachStudioHolder()` 遇到
 * `holder-already-attached` 会先请它离开再接入，host 会据此结算它留下的试用。
 *
 * @module runtime/capability
 */

/** 能力接口前缀；语义在 host，传输只做 JSON 往返。 */
const CAPABILITY_PREFIX = '/api/capability'

/** 页面 URL 上的 token；带 token 打开时所有能力请求都附 Bearer 头。 */
const pageToken = new URLSearchParams(location.search).get('token')

/** holderId 在 sessionStorage 里的键。 */
const HOLDER_KEY = 'harness.studio.capability-holder'

/** 激活范围。 */
export type ActivationScope = 'conversation' | 'home' | 'application'

/** 激活状态。 */
export type ActivationStatus = 'preview' | 'active' | 'inactive'

/** 租约结束方式。 */
export type LeaseOutcome = 'kept' | 'cancelled' | 'expired' | 'detached' | 'retired' | 'replaced'

/** 租约结束的归属。 */
export type LeaseActor = 'user' | 'agent' | 'host'

/** 一条租约的结束事实。 */
export interface LeaseEnd {
  readonly outcome: LeaseOutcome
  readonly at: number
  readonly actor: LeaseActor
  readonly reason: string
}

/** 一条激活记录。 */
export interface ActivationRecord {
  readonly id: string
  readonly capabilityId: string
  readonly packageHash: string
  readonly scope: ActivationScope
  readonly target: string
  readonly stateNamespace: string
  readonly createdAt: number
  readonly createdBy: 'user' | 'agent'
  readonly status: ActivationStatus
  readonly previousId?: string
  readonly expiresAt?: number
  readonly holderId?: string
  readonly leaseEnd?: LeaseEnd
}

/** 一条结算结果。 */
export interface SettlementRow {
  readonly activationId: string
  readonly capabilityId: string
  readonly scope: ActivationScope
  readonly target: string
  readonly outcome: LeaseOutcome
  readonly at: number
  readonly actor: LeaseActor
  readonly reason: string
}

/** manifest 里的动作输入；只用于通用表单与只读动作识别。 */
export interface ActionInputSchema {
  readonly type?: string
  readonly properties?: Readonly<Record<string, { readonly type?: string }>>
  readonly required?: readonly string[]
}

/** 动作描述（host 的 catalog 形状）。 */
export interface CapabilityActionDescriptor {
  readonly id: string
  readonly title: string
  readonly description?: string
  readonly input: ActionInputSchema
  readonly confirmation: 'none' | 'required' | 'typed'
  readonly effects: readonly string[]
  readonly projection?: {
    readonly surfaceId: string
    readonly params: Record<string, unknown>
    readonly trigger?: string
  }
}

/** 能力声明的一个表面。 */
export interface CapabilitySurfaceDecl {
  readonly id: string
  readonly title: string
  readonly kind: string
  readonly actions?: readonly string[]
  readonly entry?: { readonly stable?: boolean; readonly origin?: string }
}

/** catalog 里的一个能力。 */
export interface CapabilityDescriptor {
  readonly id: string
  readonly packageHash: string
  readonly title: string
  readonly description?: string
  readonly actions: readonly CapabilityActionDescriptor[]
  readonly surfaces: readonly CapabilitySurfaceDecl[]
}

/** host 的一次状态快照（`/api/capability/state`）。 */
export interface CapabilityState {
  readonly serverTime: number
  readonly leaseMs: number
  readonly attached: readonly string[]
  readonly active: readonly ActivationRecord[]
  readonly previews: readonly ActivationRecord[]
  readonly settlements: readonly SettlementRow[]
  readonly expired: readonly SettlementRow[]
  readonly catalog: readonly CapabilityDescriptor[]
}

/** attach 的结果。 */
export interface AttachOutcome {
  readonly holderId: string
  readonly attached: readonly string[]
  readonly settlements: readonly SettlementRow[]
  /** 这次接入是否接管了上一个页面实例还挂着的壳。 */
  readonly reclaimed: boolean
}

/** 一次动作调用的回执。 */
export interface ActionReceipt {
  readonly status: 'done' | 'denied' | 'failed' | 'confirmation_required'
  readonly receipt?: string
  readonly result?: unknown
  readonly stateVersion?: number
  readonly error?: { readonly code: string; readonly message: string }
  readonly confirmation?: { readonly token: string; readonly message: string; readonly expiresAt: number }
  readonly projection?: { readonly surfaceId: string; readonly params: Record<string, unknown> }
  readonly undo?: { readonly action: string; readonly args: Record<string, unknown> }
}

/** 宿主签发的一次性手势凭证。 */
export interface GestureToken {
  readonly token: string
  readonly kind: 'keep' | 'confirm'
  readonly recordId: string
  readonly activationId: string
  readonly actionId?: string
  readonly argsHash?: string
  readonly issuedAt: number
  readonly expiresAt: number
}

/** hostd 的自我描述；pid 在只走 Web 壳发现入口时可能缺。 */
export interface HostdInfo {
  readonly pid?: number
  readonly url: string
  readonly home?: string
  readonly startedAt?: number
  readonly recordSeq?: number
}

/** 能力事件流地址（同源，经 Web 壳转发）；壳把它当“有变化”的信号。 */
export const CAPABILITY_EVENTS_PATH = '/api/capability/events'

/** 一次对话消息的能力判定。 */
export type CapabilityIntent =
  | { readonly kind: 'act'; readonly action: string; readonly args: Record<string, unknown> }
  | { readonly kind: 'pass' }
  | { readonly kind: 'clarify'; readonly question: string }
  | { readonly kind: 'unsupported'; readonly closest: readonly string[] }

/** host 的明确拒绝；调用方只看 code/status，界面显示 message 原文。 */
export class CapabilityRequestError extends Error {
  readonly code: string
  readonly status: number

  /**
   * @param code - host 的错误码，或传输层自己的分类。
   * @param message - 给人读的原文。
   * @param status - HTTP 状态；连不上时为 0。
   */
  constructor(code: string, message: string, status: number) {
    super(message)
    this.name = 'CapabilityRequestError'
    this.code = code
    this.status = status
  }
}

/** 把任意异常读成可展示文本。 */
export function capabilityErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 读页面上的 token；没有 token 时请求不带鉴权头（loopback 且未启用 token 的宿主）。
 * @returns 头对象。
 */
function headersOf(hasBody: boolean): Headers {
  const headers = new Headers()
  if (hasBody) headers.set('content-type', 'application/json')
  if (pageToken !== null) headers.set('authorization', `Bearer ${pageToken}`)
  return headers
}

/** 一次 JSON 往返的参数。 */
interface CallOptions {
  readonly method?: 'GET' | 'POST'
  readonly body?: unknown
  readonly signal?: AbortSignal
  readonly keepalive?: boolean
}

/**
 * 打能力接口并读回 JSON；非 2xx 抛带 host 原文的错误。
 *
 * @param path - 相对 `/api/capability` 的路径。
 * @param options - 方法、请求体、取消信号与 keepalive。
 * @returns 解析后的 JSON。
 */
async function call<T>(path: string, options: CallOptions = {}): Promise<T> {
  const hasBody = options.body !== undefined
  let response: Response
  try {
    response = await fetch(CAPABILITY_PREFIX + path, {
      method: options.method ?? 'GET',
      headers: headersOf(hasBody),
      ...(hasBody ? { body: JSON.stringify(options.body) } : {}),
      cache: 'no-store',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.keepalive === true ? { keepalive: true } : {}),
    })
  } catch (error) {
    if (options.signal?.aborted === true) throw error
    throw new CapabilityRequestError(
      'unreachable',
      '无法连接本地 Harness 服务；能力的真实状态未知。',
      0,
    )
  }
  const text = await response.text()
  let body: unknown
  if (text === '') {
    body = undefined
  } else {
    try {
      body = JSON.parse(text) as unknown
    } catch {
      body = text
    }
  }
  if (!response.ok) {
    const raw = body as { error?: unknown } | undefined
    const failure = typeof raw?.error === 'object' && raw.error !== null
      ? raw.error as { code?: unknown; message?: unknown }
      : undefined
    const code = typeof failure?.code === 'string' ? failure.code : `http-${response.status}`
    const message = typeof failure?.message === 'string' && failure.message !== ''
      ? failure.message
      : typeof raw?.error === 'string' && raw.error !== ''
        ? raw.error
        : typeof body === 'string' && body !== ''
          ? body
          : `本地 Harness 服务返回 HTTP ${response.status}。`
    throw new CapabilityRequestError(code, message, response.status)
  }
  if (body === undefined || typeof body !== 'object' || body === null) {
    throw new CapabilityRequestError('bad-response', '本地 Harness 能力接口返回了无法解析的响应。', response.status)
  }
  return body as T
}

/**
 * 当前壳的 holderId：同一标签页刷新保持不变，新标签页是新的壳。
 * @returns holderId。
 */
export function studioHolderId(): string {
  const stored = sessionStorage.getItem(HOLDER_KEY)
  if (stored !== null && stored !== '') return stored
  const created = `studio:${crypto.randomUUID().slice(0, 12)}`
  sessionStorage.setItem(HOLDER_KEY, created)
  return created
}

/**
 * 读宿主当前会话 id；preview 的 conversation 目标必须与它一致。
 * @param signal - 取消信号。
 * @returns 会话 id。
 */
export async function readHostSessionId(signal?: AbortSignal): Promise<string> {
  let response: Response
  try {
    response = await fetch('/api/status', {
      headers: headersOf(false),
      cache: 'no-store',
      ...(signal === undefined ? {} : { signal }),
    })
  } catch (error) {
    if (signal?.aborted === true) throw error
    throw new CapabilityRequestError('unreachable', '无法连接本地 Harness 服务；宿主当前会话未知。', 0)
  }
  if (!response.ok) {
    throw new CapabilityRequestError('http-status', `读取宿主状态失败：HTTP ${response.status}。`, response.status)
  }
  const body = await response.json().catch(() => undefined) as { sessionId?: unknown } | undefined
  if (typeof body?.sessionId !== 'string' || body.sessionId === '') {
    throw new CapabilityRequestError('bad-response', '宿主状态没有报告 sessionId。', response.status)
  }
  return body.sessionId
}

/**
 * 接入壳。刷新后发现同一个 holderId 已经挂在 host 上时，先请上一个页面实例
 * 离开（host 按 holder-detached 结算它留下的试用），再重新接入。
 *
 * @param holderId - 壳标识。
 * @returns 接入结果。
 */
export async function attachStudioHolder(holderId: string): Promise<AttachOutcome> {
  try {
    const body = await call<{ holderId: string; attached: readonly string[]; settlements: readonly SettlementRow[] }>(
      '/attach',
      { method: 'POST', body: { holderId } },
    )
    return { ...body, reclaimed: false }
  } catch (error) {
    if (!(error instanceof CapabilityRequestError) || error.code !== 'holder-already-attached') throw error
    await detachStudioHolder(holderId, 'holder-replaced')
    const body = await call<{ holderId: string; attached: readonly string[]; settlements: readonly SettlementRow[] }>(
      '/attach',
      { method: 'POST', body: { holderId } },
    )
    return { ...body, reclaimed: true }
  }
}

/**
 * 壳离开；host 结算它持有的全部试用。
 * @param holderId - 壳标识。
 * @param reason - 离开原因，写进结算记录。
 * @returns host 结算掉的试用。
 */
export async function detachStudioHolder(holderId: string, reason: string): Promise<readonly SettlementRow[]> {
  const body = await call<{ settlements: readonly SettlementRow[] }>('/detach', {
    method: 'POST',
    body: { holderId, reason },
  })
  return body.settlements
}

/**
 * 页面关闭时请 host 让壳离开。
 *
 * 这是退场路径：页面正在消失，等不到结果；host 收不到时租约到期仍会结算。
 * 发送失败只记一条控制台告警（可观察），不改界面状态。
 *
 * @param holderId - 壳标识。
 */
export function detachOnPageHide(holderId: string): void {
  try {
    const response = fetch(`${CAPABILITY_PREFIX}/detach`, {
      method: 'POST',
      headers: headersOf(true),
      body: JSON.stringify({ holderId, reason: 'studio-closed' }),
      keepalive: true,
    })
    void response.catch((error: unknown) => {
      console.warn('[studio] 关闭时请宿主让壳离开失败；试用租约到期后由宿主结算。', error)
    })
  } catch (error) {
    console.warn('[studio] 关闭时无法发送壳离开请求；试用租约到期后由宿主结算。', error)
  }
}

/**
 * 读一次 host 状态快照。
 *
 * 带 recordId 时宿主只返回当前 record 的 conversation 激活（home/application
 * 照样返回）；不带时返回全部。壳按当前 record 读，别把别的对话的试用画进来。
 *
 * @param signal - 取消信号。
 * @param recordId - 当前 record id；省略表示不过滤。
 * @returns 状态快照。
 */
export async function readCapabilityState(signal?: AbortSignal, recordId?: string): Promise<CapabilityState> {
  const query = recordId === undefined ? '' : `?recordId=${encodeURIComponent(recordId)}`
  return await call<CapabilityState>(`/state${query}`, signal === undefined ? {} : { signal })
}

/** 发起试用的参数。 */
export interface PreviewInput {
  readonly capabilityId: string
  readonly holderId: string
  readonly scope: ActivationScope
  readonly target: string
  readonly createdBy: 'user' | 'agent'
  readonly leaseMs?: number
}

/**
 * 请 host 发一条试用租约。
 * @param input - 能力、壳、范围与目标。
 * @returns 新建的激活记录。
 */
export async function startCapabilityPreview(input: PreviewInput): Promise<ActivationRecord> {
  const body = await call<{ activation: ActivationRecord }>('/preview', {
    method: 'POST',
    body: input,
  })
  return body.activation
}

/**
 * 显式保留一条试用。
 *
 * keep 不再接受壳自报的 actor：宿主只认一次性手势 token（POST /gesture 签发）。
 * @param id - 激活 id。
 * @param gestureToken - keep 手势 token。
 * @returns 变成 active 的记录。
 */
export async function keepCapabilityActivation(id: string, gestureToken: string): Promise<ActivationRecord> {
  const body = await call<{ activation: ActivationRecord }>('/keep', {
    method: 'POST',
    body: { id, token: gestureToken },
  })
  return body.activation
}

/**
 * 向宿主取一次手势凭证。
 *
 * 请求体不带 actor：发起者由宿主签发时认定，壳不能自己声明“是用户”。
 * keep 手势绑定 record + 激活；confirm 手势还绑定 action 与参数哈希，并要求
 * 带上一次 invoke 签发的 pending token，所以 A 的凭证不能拿去确认 B。
 *
 * @param input - 手势种类与绑定事实。
 * @returns 宿主签发的手势。
 */
export async function issueCapabilityGesture(
  input:
    | { readonly kind: 'keep'; readonly recordId: string; readonly activationId: string }
    | {
      readonly kind: 'confirm'
      readonly recordId: string
      readonly activationId: string
      readonly actionId: string
      readonly promptToken: string
      readonly args: Record<string, unknown>
    },
): Promise<GestureToken> {
  const body = await call<{ gesture: GestureToken }>('/gesture', {
    method: 'POST',
    body: input,
  })
  return body.gesture
}

/**
 * 壳心跳。
 *
 * 宿主按 45 秒静默收敛壳；壳只要还活着就定时报到。没接入时宿主回
 * holder-not-attached，调用方据此重新接入。
 *
 * @param holderId - 壳标识。
 * @returns 宿主时间。
 */
export async function sendHolderHeartbeat(holderId: string): Promise<number> {
  const body = await call<{ holderId: string; serverTime: number }>('/heartbeat', {
    method: 'POST',
    body: { holderId },
  })
  return body.serverTime
}

/**
 * 重新发现 hostd。
 *
 * 先问宿主自己的自述（`/api/hostd`，含 pid 与地址）；它不可用时退回 Web 壳的
 * 同源发现入口（`/hostd`，只给地址）。两个都失败时把最先读到的失败原文抛给调用方。
 *
 * @param signal - 取消信号。
 * @returns hostd 地址与宿主自述里可用的字段。
 */
export async function readHostdInfo(signal?: AbortSignal): Promise<HostdInfo> {
  const request = async (path: string): Promise<Response> => {
    try {
      return await fetch(path, {
        headers: headersOf(false),
        cache: 'no-store',
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (error) {
      if (signal?.aborted === true) throw error
      throw new CapabilityRequestError('unreachable', '无法连接本地 Harness 服务；hostd 地址未知。', 0)
    }
  }
  let firstFailure: CapabilityRequestError | undefined
  const self = await request('/api/hostd')
  if (self.ok) {
    const body = await self.json().catch(() => undefined) as { url?: unknown } | undefined
    if (typeof body?.url === 'string' && body.url !== '') return body as HostdInfo
    firstFailure = new CapabilityRequestError('bad-response', 'hostd 自述没有给出地址。', self.status)
  } else {
    const text = await self.text().catch(() => '')
    firstFailure = new CapabilityRequestError('http-hostd', text.trim() === '' ? `读取 hostd 自述失败：HTTP ${self.status}。` : text.trim(), self.status)
  }
  const shell = await request('/hostd')
  if (shell.ok) {
    const body = await shell.json().catch(() => undefined) as { url?: unknown } | undefined
    if (typeof body?.url === 'string' && body.url !== '') return { url: body.url }
  }
  throw firstFailure ?? new CapabilityRequestError('http-hostd', '没有发现可用的 hostd。', 0)
}

/**
 * 结束一条试用。
 * @param id - 激活 id。
 * @param reason - 结束原因。
 * @returns 结束后的记录。
 */
export async function cancelCapabilityActivation(id: string, reason: string): Promise<ActivationRecord> {
  const body = await call<{ activation: ActivationRecord }>('/cancel', {
    method: 'POST',
    body: { id, actor: 'user', reason },
  })
  return body.activation
}

/**
 * 在一条激活里执行动作。
 * @param activationId - 激活 id；preview 的写只进试用命名空间。
 * @param actionId - 动作 id。
 * @param args - 参数。
 * @returns 宿主回执。
 */
export async function invokeCapabilityAction(
  activationId: string,
  actionId: string,
  args: Record<string, unknown>,
): Promise<ActionReceipt> {
  const body = await call<{ receipt: ActionReceipt }>('/invoke', {
    method: 'POST',
    body: { activationId, actionId, args },
  })
  return body.receipt
}

/**
 * 确认一个需要确认的动作。
 *
 * `token` 是宿主在 `/gesture` 签发的一次性确认手势（不是 invoke 回执里的 prompt
 * token）：它绑定 record、激活、动作与参数哈希。confirm 服务端会再取回那次 pending
 * 动作，所以把 A 的手势拿去确认 B 会被宿主拒绝。壳只转发凭据与激活 id。
 *
 * @param token - confirm 手势 token。
 * @param activationId - 动作所属激活 id。
 * @returns 执行回执；token 过期/已用过/激活失效时由宿主给出失败原文。
 */
export async function confirmCapabilityAction(token: string, activationId: string): Promise<ActionReceipt> {
  const body = await call<{ receipt: ActionReceipt }>('/confirm', {
    method: 'POST',
    body: { token, activationId },
  })
  return body.receipt
}

/**
 * 让宿主判定这句话是不是能力动作。
 *
 * 失败抛原文：路由失败不能当成 pass，否则消息会悄悄落到对话里。
 * @param message - 用户这句话。
 * @param context - 最近对话摘要。
 * @returns 判定结果。
 */
export async function resolveCapabilityIntent(message: string, context?: string): Promise<CapabilityIntent> {
  const body = await call<{ intent?: unknown }>('/resolve', {
    method: 'POST',
    body: { message, ...(context === undefined ? {} : { context }) },
  })
  const intent = body.intent
  if (typeof intent !== 'object' || intent === null) {
    throw new CapabilityRequestError('bad-response', '能力路由没有返回判定结果。', 200)
  }
  const record = intent as Record<string, unknown>
  if (record.kind === 'act' && typeof record.action === 'string' && record.action !== '') {
    return {
      kind: 'act',
      action: record.action,
      args: typeof record.args === 'object' && record.args !== null ? record.args as Record<string, unknown> : {},
    }
  }
  if (record.kind === 'pass') return { kind: 'pass' }
  if (record.kind === 'clarify' && typeof record.question === 'string') {
    return { kind: 'clarify', question: record.question }
  }
  if (record.kind === 'unsupported') {
    return {
      kind: 'unsupported',
      closest: Array.isArray(record.closest)
        ? record.closest.filter((id): id is string => typeof id === 'string')
        : [],
    }
  }
  throw new CapabilityRequestError('bad-response', `能力路由返回了不认识的判定：${JSON.stringify(record)}`, 200)
}

/**
 * 找一个不需要参数的只读动作：面板打开时用它把内容读出来。
 * @param capability - 能力描述。
 * @returns 动作；没有时 undefined。
 */
export function readActionOf(capability: CapabilityDescriptor): CapabilityActionDescriptor | undefined {
  return capability.actions.find((action) => (
    action.effects.includes('read')
    && (action.input.required ?? []).length === 0
  ))
}

/**
 * 动作需要的必填输入项；只认识字符串、数字、布尔三种原始类型。
 * @param action - 动作描述。
 * @returns 每项的键与类型。
 */
export function requiredFieldsOf(
  action: CapabilityActionDescriptor,
): readonly { readonly key: string; readonly type: 'string' | 'number' | 'boolean' }[] {
  const fields: { key: string; type: 'string' | 'number' | 'boolean' }[] = []
  for (const key of action.input.required ?? []) {
    const type = action.input.properties?.[key]?.type
    if (type === 'string' || type === 'number' || type === 'boolean') fields.push({ key, type })
  }
  return fields
}

/**
 * 动作是否能在界面上直接执行：必填项都存在且是能生成的原始类型。
 *
 * 需要确认的动作不再被这里挡住：先 invoke 拿宿主签发的确认 token，再走确认行。
 * @param action - 动作描述。
 * @returns 不能执行时返回原因；能执行时 undefined。
 */
export function actionBlockerOf(action: CapabilityActionDescriptor): string | undefined {
  const known = new Set(['string', 'number', 'boolean'])
  const required = action.input.required ?? []
  const unsupported = required.filter((key) => {
    const type = action.input.properties?.[key]?.type
    return !known.has(typeof type === 'string' ? type : '')
  })
  if (unsupported.length > 0) {
    return `参数 ${unsupported.join('、')} 不是界面能生成的简单输入，这个动作在这里不能执行。`
  }
  return undefined
}
