/**
 * 最小 capability runtime：manifest 加载、目录、解析、执行、宿主侧状态。
 *
 * 只实现当前产品需要的一条主路径：user principal、单动作、read/write-state；
 * 没有 confirmation 流程、没有服务组合、没有旧语义。
 */
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from 'cordis'
import { systemMessage, userMessage } from '@new-harness/llm'

export { ActivationStore } from './activation.ts'
export type {
  ActivationActor,
  ActivationFilter,
  ActivationInput,
  ActivationRecord,
  ActivationScope,
  ActivationStatus,
  ActivationStoreOptions,
} from './activation.ts'

/** 一个 action 的 manifest 形状。 */
export interface ActionDescriptor {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly examples: readonly string[]
  readonly input: { readonly type: 'object'; readonly properties: Record<string, unknown>; readonly required?: readonly string[]; readonly additionalProperties?: false }
  readonly output?: { readonly result?: Record<string, unknown> }
  readonly preconditions?: readonly { readonly kind: string }[]
  readonly authority: readonly string[]
  readonly confirmation: 'none' | 'required' | 'typed'
  readonly confirmationMessage?: string
  readonly effects: readonly string[]
  readonly idempotency?: 'none' | 'key'
  readonly timeoutMs?: number
  readonly undo?: { readonly action: string }
  readonly projection?: { readonly surfaceId: string; readonly params: Record<string, string>; readonly trigger: string }
  readonly stateWrite?: { readonly mode: 'replace' }
  readonly visibleToModel?: boolean
}

/** 一个能力包的 manifest。 */
export interface CapabilityManifest {
  readonly id: string
  readonly version: string
  readonly capabilityApi: number
  readonly title: string
  readonly description: string
  readonly permissions: readonly string[]
  readonly actions: readonly ActionDescriptor[]
  readonly state?: {
    readonly schema: Record<string, unknown>
    readonly scope: 'global' | 'session'
    readonly onUninstall: string
    readonly onSessionDelete?: string
  }
  readonly surfaces?: readonly { readonly id: string; readonly title: string; readonly kind: string; readonly actions: readonly string[]; readonly entry: Record<string, unknown> }[]
}

/** 已加载的能力。 */
export interface LoadedCapability {
  readonly manifest: CapabilityManifest
  readonly dir: string
  readonly hasClient: boolean
  readonly actions: Readonly<Record<string, (ctx: HandlerContext, args: Record<string, unknown>) => Promise<HandlerResult>>>
}

/** handler 返回。 */
export interface HandlerResult {
  readonly receipt: string
  readonly result?: unknown
  readonly state?: unknown
  readonly undoArgs?: Record<string, unknown>
}

/** handler 的宿主绑定。 */
export interface HandlerContext {
  readonly capabilityId: string
  readonly principal: string
  readonly sessionId: string
  readonly state: { read(): unknown }
  readonly log: (level: string, message: string) => void
}

/** 动作回执。 */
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

/** 解析结果。 */
export type IntentResult =
  | { readonly kind: 'act'; readonly action: string; readonly args: Record<string, unknown> }
  | { readonly kind: 'pass' }
  | { readonly kind: 'clarify'; readonly question: string }
  | { readonly kind: 'unsupported'; readonly closest: readonly string[] }

/** runtime 选项。 */
export interface CapabilityRuntimeOptions {
  /** capability 根目录。 */
  readonly root: string
  /** 状态根目录。 */
  readonly stateRoot: string
  /** 当前 harness（用于 LLM 与 session id）。 */
  readonly harness: () => { readonly ctx: Context; readonly sessionId: string; readonly modelSelection: { readonly provider: string; readonly model: string } }
  /** 内置能力（与目录能力同一形状）。 */
  readonly builtins?: readonly LoadedCapability[]
}

/** runtime。 */
export interface CapabilityRuntime {
  readonly catalog: readonly LoadedCapability[]
  resolve(message: string, context?: string): Promise<IntentResult>
  invoke(actionId: string, args: Record<string, unknown>, principal: string, sessionId: string, expectedVersion?: number, options?: InvokeOptions): Promise<ActionReceipt>
  confirm(token: string, principal: string, validate?: (context: ConfirmContext) => Promise<boolean>): Promise<ActionReceipt>
}

/** 一次调用的状态/预览选项。 */
export interface InvokeOptions {
  /** 状态命名空间覆盖；preview 用它隔离写，不碰 live。 */
  readonly stateNamespace?: string
  /** 预览：拒绝 external/destructive 副作用，写只进预览命名空间。 */
  readonly preview?: boolean
  /** 本次动作所属的 activation id；确认时必须复核它仍然有效。 */
  readonly activationId?: string
}

/** 确认前复核的上下文。 */
export interface ConfirmContext {
  /** 动作所属能力 id。 */
  readonly capabilityId: string
  /** 动作所属会话 id。 */
  readonly sessionId: string
  /** 动作所属 activation id；没有时为 undefined。 */
  readonly activationId?: string
}

/** 简单的 JSON 文件状态。 */
class StateStore {
  constructor(private readonly root: string) {}

  private path(capabilityId: string, scope: 'global' | 'session', sessionId: string, namespace?: string): string {
    if (namespace !== undefined) {
      const safe = namespace.replace(/[^a-zA-Z0-9._-]/g, '_')
      return join(this.root, `${capabilityId}.${safe}.json`)
    }
    return join(this.root, scope === 'session' ? `${capabilityId}.${sessionId}.json` : `${capabilityId}.json`)
  }

  async read(capabilityId: string, scope: 'global' | 'session', sessionId: string, namespace?: string): Promise<{ version: number; value: unknown }> {
    let text: string
    try {
      text = await readFile(this.path(capabilityId, scope, sessionId, namespace), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 0, value: undefined }
      throw error
    }
    const parsed = JSON.parse(text) as { version?: unknown; value?: unknown }
    return { version: typeof parsed.version === 'number' ? parsed.version : 0, value: parsed.value }
  }

  async write(capabilityId: string, scope: 'global' | 'session', sessionId: string, value: unknown, version: number, namespace?: string): Promise<number> {
    const next = version + 1
    await mkdir(this.root, { recursive: true })
    const target = this.path(capabilityId, scope, sessionId, namespace)
    const temp = `${target}.tmp`
    await writeFile(temp, JSON.stringify({ version: next, value }), 'utf8')
    await rename(temp, target)
    return next
  }
}

/** 校验 manifest 的最小安全不变式；非法整包拒绝。 */
function validManifest(manifest: CapabilityManifest): boolean {
  if (manifest.capabilityApi !== 1) return false
  if (!Array.isArray(manifest.actions) || manifest.actions.length === 0) return false
  if (manifest.state !== undefined) {
    if (manifest.state.scope !== 'global' && manifest.state.scope !== 'session') return false
    if (typeof manifest.state.onUninstall !== 'string') return false
    if (manifest.state.scope === 'session' && manifest.state.onSessionDelete === undefined) return false
    if (!manifest.permissions.includes(`state:${manifest.state.scope}`)) return false
  }
  const actionIds = new Set(manifest.actions.map((action) => action.id))
  for (const action of manifest.actions) {
    if (!action.id.startsWith(`${manifest.id}.`)) return false
    if (!Array.isArray(action.effects) || action.effects.length === 0) return false
    if (!Array.isArray(action.authority) || action.authority.length === 0) return false
    if (!['none', 'required', 'typed'].includes(action.confirmation)) return false
    if (action.effects.includes('destructive') || action.effects.includes('external')) {
      if (action.authority.length !== 1 || action.authority[0] !== 'user') return false
      if (action.confirmation === 'none') return false
    }
    if (action.effects.includes('write-state')) {
      if (action.authority.length !== 1 || action.authority[0] !== 'user') return false
      if (manifest.state === undefined || action.stateWrite === undefined) return false
      if (action.confirmation === 'none' && action.undo === undefined) return false
    }
    if (action.visibleToModel === true && !action.effects.includes('read')) return false
    if (action.projection !== undefined && (action.projection.surfaceId === '' || !['onSuccess', 'onChange', 'onDemand'].includes(action.projection.trigger))) return false
  }
  for (const surface of manifest.surfaces ?? []) {
    if (surface.id === '' || surface.title === '') return false
    if (surface.actions.some((id) => !actionIds.has(id))) return false
  }
  return true
}
async function readManifest(dir: string): Promise<CapabilityManifest | undefined> {
  const text = await readFile(join(dir, 'manifest.json'), 'utf8').catch(() => undefined)
  if (text === undefined) return undefined
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined }
  if (typeof value !== 'object' || value === null) return undefined
  const manifest = value as Partial<CapabilityManifest>
  if (typeof manifest.id !== 'string' || !/^[a-z0-9]+\.[a-z0-9-]+$/.test(manifest.id)) return undefined
  if (manifest.capabilityApi !== 1) return undefined
  if (!Array.isArray(manifest.actions) || manifest.actions.length === 0) return undefined
  if (!validManifest(manifest as CapabilityManifest)) return undefined
  return manifest as CapabilityManifest
}

/**
 * 加载 capability 根目录。
 * @param root - 根目录。
 * @returns 已加载能力。
 */
export async function loadCapabilities(root: string): Promise<LoadedCapability[]> {
  const dirs = await readdir(root, { withFileTypes: true }).catch(() => undefined)
  if (dirs === undefined) return []
  const loaded: LoadedCapability[] = []
  for (const dirent of dirs) {
    if (!dirent.isDirectory()) continue
    const dir = join(root, dirent.name)
    const manifest = await readManifest(dir)
    if (manifest === undefined) continue
    const module = await import(`file://${join(dir, 'server.mjs')}?t=${Date.now()}`).catch(() => undefined)
    const actions = (module as { actions?: unknown } | undefined)?.actions
    if (typeof actions !== 'object' || actions === null) continue
    const client = await readFile(join(dir, 'client.mjs'), 'utf8').catch(() => undefined)
    const table: Record<string, (ctx: HandlerContext, args: Record<string, unknown>) => Promise<HandlerResult>> = {}
    let valid = true
    for (const action of manifest.actions) {
      const handler = (actions as Record<string, unknown>)[action.id]
      if (typeof handler !== 'function') { valid = false; break }
      table[action.id] = handler as (ctx: HandlerContext, args: Record<string, unknown>) => Promise<HandlerResult>
    }
    if (!valid) continue
    loaded.push({ manifest, dir: dirent.name, hasClient: client !== undefined, actions: table })
  }
  return loaded
}

/** 从路径取值；只用于 projection.params 的白名单映射。 */
function readPath(source: Record<string, unknown>, path: string): unknown {
  let current: unknown = source
  for (const segment of path.split('.')) {
    if (typeof current !== 'object' || current === null) return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

/** 生成投影参数；未命中的键省略。 */
function projectionParams(
  params: Readonly<Record<string, string>>,
  args: Record<string, unknown>,
  result: unknown,
  state: unknown,
): Record<string, unknown> {
  const output: Record<string, unknown> = {}
  for (const [key, path] of Object.entries(params)) {
    const value = readPath({ args, result, state }, path)
    if (value !== undefined) output[key] = value
  }
  return output
}
async function resolveIntent(
  harness: CapabilityRuntimeOptions['harness'],
  capabilities: readonly LoadedCapability[],
  message: string,
  context: string | undefined,
): Promise<IntentResult> {
  const selected = harness()
  const actions = capabilities.flatMap((capability) => capability.manifest.actions.map((action) => ({
    id: action.id,
    title: action.title,
    description: action.description,
    examples: action.examples,
    input: action.input,
  })))
  const system = [
    '你是 Harness 的能力路由器。不要回答问题，只判断用户这句话是不是要调用下面某个能力动作。',
    '可用动作：',
    ...actions.map((action) => `- ${action.id}：${action.description}；示例：${action.examples.join(' / ')}；参数：${JSON.stringify(action.input)}`),
    '规则：',
    '- 明确要求记录/搜索笔记 → 选对应动作，并给出参数。',
    '- 普通聊天、解释、问答、需要 agent 做事 → pass。',
    '- 动作存在但缺少必要参数 → clarify。',
    '- 没有对应动作 → unsupported，并给最接近的 0–2 个 id。',
    '只输出一行 JSON：{"kind":"act","action":"...","args":{...}} 或 {"kind":"pass"} 或 {"kind":"clarify","question":"..."} 或 {"kind":"unsupported","closest":["..."]}。',
  ].join('\n')
  const content = context === undefined ? `新消息：${message}` : `最近对话：\n${context}\n\n新消息：${message}`
  const ask = async (prompt: string): Promise<string> => {
    const reply = await selected.ctx.llm.call({
      route: { provider: selected.modelSelection.provider, model: selected.modelSelection.model },
      messages: [systemMessage(prompt), userMessage(content)],
      maxTokens: 240,
      temperature: 0,
    })
    return reply.text.trim()
  }
  const parse = (raw: string): Record<string, unknown> | undefined => {
    const match = raw.match(/\{[\s\S]*\}/)
    if (match === null) return undefined
    try {
      const value = JSON.parse(match[0]) as unknown
      return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
    } catch {
      return undefined
    }
  }
  const normalize = (text: string): string => text.replace(/[\s，。！？、,.!?]/g, '')
  const looksLikeAction = actions.some((action) => action.examples.some((example) => {
    const a = normalize(message)
    const b = normalize(example)
    return a === b || a.includes(b) || b.includes(a)
  }))
  let parsed = parse(await ask(system))
  if (parsed?.kind === 'pass' && looksLikeAction) {
    // 示例级命中时不允许静默落 chat：再问一次，强制在动作里选。
    parsed = parse(await ask(`${system}\n用户消息与上面某个动作的示例高度相似。不能返回 pass；必须在动作里选一个；缺少参数则返回 clarify。`))
  }
  if (parsed === undefined) {
    return { kind: 'unsupported', closest: actions.slice(0, 2).map((entry) => entry.id) }
  }
  if (parsed.kind === 'act' && typeof parsed.action === 'string') {
    const action = capabilities.flatMap((c) => c.manifest.actions).find((entry) => entry.id === parsed?.action)
    if (action === undefined) return { kind: 'unsupported', closest: actions.slice(0, 2).map((entry) => entry.id) }
    const args = typeof parsed.args === 'object' && parsed.args !== null ? parsed.args as Record<string, unknown> : {}
    for (const key of action.input.required ?? []) {
      if (typeof args[key] !== 'string' || (args[key] as string).trim() === '') {
        return { kind: 'clarify', question: '要记/找的内容是什么？' }
      }
    }
    return { kind: 'act', action: action.id, args }
  }
  if (parsed.kind === 'clarify' && typeof parsed.question === 'string') return { kind: 'clarify', question: parsed.question }
  if (parsed.kind === 'unsupported') {
    return {
      kind: 'unsupported',
      closest: Array.isArray(parsed.closest) ? parsed.closest.filter((id): id is string => typeof id === 'string').slice(0, 2) : [],
    }
  }
  if (parsed.kind === 'pass' && !looksLikeAction) return { kind: 'pass' }
  return { kind: 'unsupported', closest: actions.slice(0, 2).map((entry) => entry.id) }
}

/** 校验 action 参数的最小子集；返回错误文本或 undefined。 */
function validateArgs(action: ActionDescriptor, args: Record<string, unknown>): string | undefined {
  const properties = action.input.properties as Record<string, { type?: string }>
  for (const key of Object.keys(args)) {
    if (properties[key] === undefined) return `未知参数 ${key}`
  }
  for (const key of action.input.required ?? []) {
    const value = args[key]
    if (value === undefined) return `缺少参数 ${key}`
    const type = properties[key]?.type
    if (type === 'string' && (typeof value !== 'string' || value.trim() === '')) return `参数 ${key} 必须是非空字符串`
    if (type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) return `参数 ${key} 必须是数字`
    if (type === 'boolean' && typeof value !== 'boolean') return `参数 ${key} 必须是布尔值`
    if (type === 'array' && !Array.isArray(value)) return `参数 ${key} 必须是数组`
    if (type === 'object' && (typeof value !== 'object' || value === null || Array.isArray(value))) return `参数 ${key} 必须是对象`
  }
  return undefined
}

/**
 * 创建 capability runtime。
 * @param options - root/stateRoot/harness。
 * @returns runtime。
 */
export async function createCapabilityRuntime(options: CapabilityRuntimeOptions): Promise<CapabilityRuntime> {
  const loaded = await loadCapabilities(options.root)
  const capabilities = [...(options.builtins ?? []), ...loaded]
  const store = new StateStore(options.stateRoot)
  const pending = new Map<string, {
    readonly capability: LoadedCapability
    readonly action: ActionDescriptor
    readonly args: Record<string, unknown>
    readonly principal: string
    readonly sessionId: string
    readonly expectedVersion?: number
    readonly invokeOptions?: InvokeOptions
    readonly expiresAt: number
  }>()

  const locks = new Map<string, Promise<unknown>>()
  const executeUnlocked = async (
    capability: LoadedCapability,
    action: ActionDescriptor,
    args: Record<string, unknown>,
    principal: string,
    sessionId: string,
    expectedVersion?: number,
    invokeOptions?: InvokeOptions,
  ): Promise<ActionReceipt> => {
    const scope = capability.manifest.state?.scope ?? 'global'
    if (invokeOptions?.preview === true && action.effects.some((effect) => effect === 'external' || effect === 'destructive')) {
      return { status: 'failed', error: { code: 'preview-forbidden-effect', message: '试用里不能执行会留下痕迹的外部/破坏性动作' } }
    }
    if (action.preconditions?.some((precondition) => precondition.kind === 'idle')) {
      const phase = (options.harness() as { agent?: { agent?: { phase?: string } } }).agent?.agent?.phase
      if (phase !== 'idle') {
        return { status: 'failed', error: { code: 'not-idle', message: '当前会话还在运行，先等它结束' } }
      }
    }
    const current = await store.read(capability.manifest.id, scope, sessionId, invokeOptions?.stateNamespace)
    if (expectedVersion !== undefined && current.version !== expectedVersion) {
      return { status: 'failed', error: { code: 'conflict', message: '状态已被更新，请刷新后重试' } }
    }
    const handler = capability.actions[action.id]
    try {
      const timeoutMs = action.timeoutMs
      const timedOut = Symbol('timeout')
      const run = handler({
        capabilityId: capability.manifest.id,
        principal,
        sessionId,
        state: { read: () => current.value },
        log: (level, message) => console.log(`[capability:${level}] ${capability.manifest.id}: ${message}`),
      }, args)
      const result = timeoutMs === undefined || timeoutMs <= 0
        ? await run
        : await Promise.race([
            run,
            new Promise<typeof timedOut>((resolvePromise) => {
              setTimeout(() => resolvePromise(timedOut), timeoutMs)
            }),
          ])
      if (typeof result === 'symbol') {
        return { status: 'failed', error: { code: 'timeout', message: `动作超过 ${timeoutMs}ms 未完成` } }
      }
      const projection = action.projection === undefined
        ? undefined
        : {
            surfaceId: `${capability.manifest.id}.${action.projection.surfaceId}`,
            params: projectionParams(action.projection.params, args, result.result, result.state ?? current.value),
          }
      if (result.state !== undefined) {
        if (!action.effects.includes('write-state') || action.stateWrite === undefined || capability.manifest.state === undefined) {
          return { status: 'failed', error: { code: 'state-not-allowed', message: '动作返回了状态，但没有声明 write-state' } }
        }
        const version = await store.write(capability.manifest.id, scope, sessionId, result.state, current.version, invokeOptions?.stateNamespace)
        return {
          status: 'done',
          receipt: result.receipt,
          ...(result.result === undefined ? {} : { result: result.result }),
          stateVersion: version,
          ...(projection === undefined ? {} : { projection }),
          ...(action.undo === undefined ? {} : { undo: { action: action.undo.action, args: result.undoArgs ?? {} } }),
        }
      }
      return {
        status: 'done',
        receipt: result.receipt,
        ...(result.result === undefined ? {} : { result: result.result }),
        ...(projection === undefined ? {} : { projection }),
        ...(action.undo === undefined ? {} : { undo: { action: action.undo.action, args: result.undoArgs ?? {} } }),
      }
    } catch (error) {
      return { status: 'failed', error: { code: 'handler-failed', message: error instanceof Error ? error.message : String(error) } }
    }
  }

  /**
   * 同一能力、同一 scope、同一会话串行执行；expectedVersion 检查与写入不会被并发穿插。
   */
  const execute = async (
    capability: LoadedCapability,
    action: ActionDescriptor,
    args: Record<string, unknown>,
    principal: string,
    sessionId: string,
    expectedVersion?: number,
    invokeOptions?: InvokeOptions,
  ): Promise<ActionReceipt> => {
    const key = `${capability.manifest.id}:${capability.manifest.state?.scope ?? 'global'}:${sessionId}:${invokeOptions?.stateNamespace ?? 'live'}`
    const previous = locks.get(key) ?? Promise.resolve()
    const next = previous.then(
      () => executeUnlocked(capability, action, args, principal, sessionId, expectedVersion, invokeOptions),
      () => executeUnlocked(capability, action, args, principal, sessionId, expectedVersion, invokeOptions),
    )
    locks.set(key, next.catch(() => undefined))
    return await next
  }

  return {
    catalog: capabilities,
    resolve: (message, context) => resolveIntent(options.harness, capabilities, message, context),
    invoke: async (actionId, args, principal, sessionId, expectedVersion, invokeOptions) => {
      const capability = capabilities.find((entry) => entry.manifest.actions.some((action) => action.id === actionId))
      const action = capability?.manifest.actions.find((entry) => entry.id === actionId)
      if (capability === undefined || action === undefined) {
        return { status: 'failed', error: { code: 'unknown-action', message: `没有 ${actionId} 这个动作` } }
      }
      if (!action.authority.includes(principal)) {
        return { status: 'denied', error: { code: 'unauthorized', message: '这个动作不能由当前主体执行' } }
      }
      const validation = validateArgs(action, args)
      if (validation !== undefined) {
        return { status: 'failed', error: { code: 'invalid-args', message: validation } }
      }
      if (invokeOptions?.preview === true && action.effects.some((effect) => effect === 'external' || effect === 'destructive')) {
        return { status: 'failed', error: { code: 'preview-forbidden-effect', message: '试用里不能执行会留下痕迹的外部/破坏性动作' } }
      }
      if (action.confirmation !== 'none') {
        const token = crypto.randomUUID()
        const expiresAt = Date.now() + 120_000
        pending.set(token, { capability, action, args, principal, sessionId, ...(expectedVersion === undefined ? {} : { expectedVersion }), ...(invokeOptions === undefined ? {} : { invokeOptions }), expiresAt })
        return {
          status: 'confirmation_required',
          confirmation: {
            token,
            message: action.confirmationMessage ?? action.title,
            expiresAt,
          },
        }
      }
      return await execute(capability, action, args, principal, sessionId, expectedVersion, invokeOptions)
    },
    confirm: async (token, principal, validate) => {
      const entry = pending.get(token)
      if (entry === undefined) {
        return { status: 'failed', error: { code: 'unknown-confirmation', message: '确认已失效，请重试' } }
      }
      pending.delete(token)
      if (entry.expiresAt < Date.now()) {
        return { status: 'failed', error: { code: 'confirmation-expired', message: '确认已过期，请重试' } }
      }
      if (entry.principal !== principal) {
        return { status: 'denied', error: { code: 'unauthorized', message: '确认主体不匹配' } }
      }
      if (entry.invokeOptions?.activationId !== undefined && validate !== undefined) {
        const valid = await validate({
          capabilityId: entry.capability.manifest.id,
          sessionId: entry.sessionId,
          activationId: entry.invokeOptions.activationId,
        })
        if (!valid) {
          return { status: 'failed', error: { code: 'activation-inactive', message: '这个动作所属的激活已失效' } }
        }
      }
      return await execute(entry.capability, entry.action, entry.args, entry.principal, entry.sessionId, entry.expectedVersion, entry.invokeOptions)
    },
  }
}
