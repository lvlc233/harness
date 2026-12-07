/**
 * Atelier host：从零组装的 capability-first 宿主入口。
 *
 * 只使用基础设施包（base / host-api / session persistence），不 import 旧
 * apps/web 或旧 client-ui；静态产物来自 apps/atelier/dist。
 */
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { readFile, stat, unlink } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { createHarness, type Harness } from '@new-harness/base'
import {
  createApprovalBroker,
  createHarnessApi,
} from '@new-harness/host-api'
import { guardRequest } from './guard.ts'
import { listSessions } from '@new-harness/session-persistence-jsonl'
import { ActivationStore, createCapabilityRuntime, type LoadedCapability } from '@new-harness/capability-runtime'

/** host 选项。 */
export interface AtelierHostOptions {
  /** 端口；0 表示随机。 */
  readonly port?: number
  /** base home。 */
  readonly home?: string
  /** 工具 cwd。 */
  readonly cwd?: string
  /** 静态产物目录；默认 apps/atelier/dist。 */
  readonly dist?: string
}

/** 启动结果。 */
export interface AtelierHost {
  /** 监听地址。 */
  readonly url: string
  /** 初始会话 id。 */
  readonly sessionId: string
  /** 关闭。 */
  close(): Promise<void>
}

/** 把未知错误压成一行。 */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 静态文件 content-type。 */
const MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
}

/**
 * 启动 atelier host。
 * @param options - 端口、home、cwd、dist。
 * @returns host。
 */
export async function startAtelierHost(options: AtelierHostOptions = {}): Promise<AtelierHost> {
  const home = resolve(options.home ?? '.harness')
  const cwd = resolve(options.cwd ?? process.cwd())
  const dist = resolve(options.dist ?? 'apps/atelier/dist')
  const approvalBroker = createApprovalBroker()
  let harness: Harness = await createHarness({ home, cwd })

  /** 清空全部会话并启动新会话；单个文件删除失败不静默吞掉。 */
  const clearAll = async (): Promise<{ removed: number; sessionId: string; failed: number }> => {
    const rows = await listSessions(home)
    const fresh = await createHarness({ home, cwd })
    const previous = harness
    harness = fresh
    await previous.dispose()
    let removed = 0
    let failed = 0
    for (const row of rows) {
      if (row.id === fresh.sessionId) continue
      await activations.deleteConversation(row.id)
      try {
        await unlink(join(home, 'sessions', `${row.id}.jsonl`))
        removed += 1
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        failed += 1
      }
    }
    return { removed, sessionId: fresh.sessionId, failed }
  }

  /** 内置第一方能力：会话与当前方式。 */
  const builtins: LoadedCapability[] = [
    {
      dir: '',
      hasClient: false,
      manifest: {
        id: 'harness.session',
        version: '1.0.0',
        capabilityApi: 1,
        title: '会话',
        description: '查看、清空会话',
        permissions: [],
        actions: [
          {
            id: 'harness.session.list',
            title: '查看会话',
            description: '列出宿主保存的会话',
            examples: ['我想看会话', '有哪些会话'],
            input: { type: 'object', properties: {}, required: [], additionalProperties: false },
            authority: ['user'],
            confirmation: 'none',
            effects: ['read'],
            timeoutMs: 5000,
            visibleToModel: true,
          },
          {
            id: 'harness.session.clear',
            title: '清空全部会话',
            description: '删除全部会话并开始一个新会话',
            examples: ['清空会话', '把所有会话删掉'],
            input: { type: 'object', properties: {}, required: [], additionalProperties: false },
            authority: ['user'],
            confirmation: 'required',
            confirmationMessage: '将删除全部会话，不可恢复。',
            effects: ['destructive'],
            timeoutMs: 10000,
          },
        ],
      },
      actions: {
        'harness.session.list': async () => {
          const rows = await listSessions(home)
          return { receipt: `${rows.length} 个会话`, result: { sessions: rows } }
        },
        'harness.session.clear': async () => {
          const result = await clearAll()
          return {
            receipt: result.failed === 0
              ? `已清空 ${result.removed} 个会话`
              : `已清空 ${result.removed} 个会话，${result.failed} 个文件删除失败`,
            result,
          }
        },
      },
    },
    {
      dir: '',
      hasClient: false,
      manifest: {
        id: 'harness.inspect',
        version: '1.0.0',
        capabilityApi: 1,
        title: '当前方式',
        description: '查看当前 agent profile',
        permissions: [],
        actions: [
          {
            id: 'harness.inspect.profile',
            title: '查看当前方式',
            description: '查看当前会话使用的 agent profile',
            examples: ['现在是什么模式', '当前用什么方式'],
            input: { type: 'object', properties: {}, required: [], additionalProperties: false },
            authority: ['user'],
            confirmation: 'none',
            effects: ['read'],
            timeoutMs: 5000,
            visibleToModel: true,
          },
        ],
      },
      actions: {
        'harness.inspect.profile': async () => ({
          receipt: harness.mode.id,
          result: {
            profile: {
              id: harness.mode.id,
              title: harness.mode.id,
              description: harness.mode.description ?? '',
              organization: harness.mode.organization.kind,
            },
            planning: harness.planning,
          },
        }),
      },
    },
  ]

  const capabilities = await createCapabilityRuntime({
    root: join(home, 'capabilities'),
    stateRoot: join(home, 'capability-state'),
    harness: () => harness,
    builtins,
  })
  const activations = new ActivationStore({ root: join(home, 'capability-activations') })
  await activations.ready()

  const activeActivationFor = async (capabilityId: string, sessionId: string): Promise<Awaited<ReturnType<ActivationStore['list']>>[number] | undefined> => {
    const live = await activations.list({ capabilityId, status: 'active' })
    return live.find((record) => (record.scope === 'conversation' && record.target === sessionId)
      || (record.scope === 'home' && record.target === 'local')
      || (record.scope === 'application' && record.target === 'application'))
  }

  /**
   * 能力在某个会话是否被激活：会话级精确匹配，home/application 作为更宽的范围。
   * @param capabilityId - 能力 id。
   * @param sessionId - 当前会话 id。
   * @returns 是否可用于这个会话。
   */
  const isActivated = async (capabilityId: string, sessionId: string): Promise<boolean> =>
    (await activeActivationFor(capabilityId, sessionId)) !== undefined

  /**
   * 找某动作所属的能力；找不到时 undefined。
   * @param actionId - 动作 id。
   * @returns 能力。
   */
  const capabilityOfAction = (actionId: string): LoadedCapability | undefined =>
    capabilities.catalog.find((entry) => entry.manifest.actions.some((action) => action.id === actionId))

  /**
   * 计算一个已加载能力的内容身份：manifest + server + client 的 sha256。
   * 内置能力没有目录，用稳定的 builtin 身份，不伪装成内容哈希。
   * @param entry - 已加载能力。
   * @returns 内容身份。
   */
  const capabilityHash = async (entry: LoadedCapability): Promise<string> => {
    if (entry.dir === '') return `builtin:${entry.manifest.id}:${entry.manifest.version}`
    const hasher = createHash('sha256')
    for (const name of ['manifest.json', 'server.mjs', 'client.mjs']) {
      const body = await readFile(join(home, 'capabilities', entry.dir, name)).catch(() => undefined)
      hasher.update(name)
      if (body !== undefined) hasher.update(body)
    }
    return hasher.digest('hex')
  }

  /**
   * 按 id 找能力；找不到时给出明确错误。
   * @param id - 能力 id。
   * @returns 已加载能力。
   */
  const capabilityOf = (id: string): LoadedCapability => {
    const entry = capabilities.catalog.find((candidate) => candidate.manifest.id === id)
    if (entry === undefined) throw new Error(`capability "${id}" is not loaded`)
    return entry
  }

  /** 读 JSON 请求体。 */
  const readJson = async (request: import('node:http').IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const text = Buffer.concat(chunks).toString('utf8')
    if (text === '') return {}
    const value = JSON.parse(text) as unknown
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('body must be an object')
    return value as Record<string, unknown>
  }

  /** 写 JSON。 */
  const sendJson = (response: import('node:http').ServerResponse, statusCode: number, value: unknown): void => {
    response.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    response.end(JSON.stringify(value))
  }

  const status = () => ({
    schemaVersion: 1 as const,
    sessionId: harness.sessionId,
    home,
    cwd,
    model: harness.modelSelection.model,
    provider: harness.modelSelection.provider,
    accepting: true,
    closing: false,
    plan: harness.planning,
  })

  const api = createHarnessApi({
    harness: () => harness,
    approvalBroker,
    requireLoopbackHost: true,
    status,
  })

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    try {
      const guarded = guardRequest(request)
      if (!guarded.ok) {
        sendJson(response, guarded.status, { error: guarded.error })
        return
      }
      if (url.pathname === '/api/atelier/catalog') {
        sendJson(response, 200, {
          capabilities: capabilities.catalog.map((entry) => ({
            id: entry.manifest.id,
            title: entry.manifest.title,
            description: entry.manifest.description,
            ...(entry.hasClient ? { clientUrl: `/atelier/capabilities/${encodeURIComponent(entry.dir)}/client.mjs` } : {}),
            actions: entry.manifest.actions.map((action) => ({ id: action.id, title: action.title, description: action.description })),
            surfaces: entry.manifest.surfaces ?? [],
          })),
        })
        return
      }
      if (url.pathname === '/api/atelier/activations/history' && request.method === 'GET') {
        const scope = url.searchParams.get('scope')
        if (scope !== null && scope !== 'conversation' && scope !== 'home' && scope !== 'application') {
          sendJson(response, 400, { error: 'scope must be conversation, home or application' })
          return
        }
        const target = url.searchParams.get('target') ?? undefined
        const history = await activations.history()
        sendJson(response, 200, {
          activations: history.filter((record) => (scope === null || record.scope === scope)
            && (target === undefined || record.target === target)),
        })
        return
      }
      if (url.pathname === '/api/atelier/activations' && request.method === 'GET') {
        const scope = url.searchParams.get('scope')
        if (scope !== null && scope !== 'conversation' && scope !== 'home' && scope !== 'application') {
          sendJson(response, 400, { error: 'scope must be conversation, home or application' })
          return
        }
        const status = url.searchParams.get('status')
        if (status !== null && status !== 'preview' && status !== 'active' && status !== 'inactive') {
          sendJson(response, 400, { error: 'status must be preview, active or inactive' })
          return
        }
        const target = url.searchParams.get('target') ?? undefined
        sendJson(response, 200, {
          activations: await activations.list({
            ...(scope === null ? {} : { scope }),
            ...(status === null ? {} : { status }),
            ...(target === undefined ? {} : { target }),
          }),
        })
        return
      }
      if (url.pathname === '/api/atelier/activations' && request.method === 'POST') {
        const body = await readJson(request)
        if (typeof body.capabilityId !== 'string' || body.capabilityId.trim() === '') {
          sendJson(response, 400, { error: 'capabilityId must be a non-empty string' })
          return
        }
        const scope = body.scope
        if (scope !== 'conversation' && scope !== 'home' && scope !== 'application') {
          sendJson(response, 400, { error: 'scope must be conversation, home or application' })
          return
        }
        const target = typeof body.target === 'string' && body.target.trim() !== ''
          ? body.target.trim()
          : scope === 'conversation'
            ? harness.sessionId
            : scope === 'home'
              ? 'local'
              : 'application'
        if (scope !== 'conversation' && target !== (scope === 'home' ? 'local' : 'application')) {
          sendJson(response, 400, { error: `${scope} activation target must be "${scope === 'home' ? 'local' : 'application'}"` })
          return
        }
        const entry = capabilityOf(body.capabilityId.trim())
        const activationScope = scope as 'conversation' | 'home' | 'application'
        const input = {
          capabilityId: entry.manifest.id,
          packageHash: await capabilityHash(entry),
          scope: activationScope,
          target,
          createdBy: 'user' as const,
        }
        const record = body.preview === true
          ? await activations.preview(input)
          : await activations.activate(input)
        sendJson(response, 200, { activation: record })
        return
      }
      if (url.pathname === '/api/atelier/activations/fork' && request.method === 'POST') {
        const body = await readJson(request)
        if (typeof body.from !== 'string' || body.from === '' || typeof body.to !== 'string' || body.to === '') {
          sendJson(response, 400, { error: 'from and to must be non-empty session ids' })
          return
        }
        sendJson(response, 200, { activations: await activations.forkConversation(body.from, body.to) })
        return
      }
      if (url.pathname === '/api/atelier/activations/delete-conversation' && request.method === 'POST') {
        const body = await readJson(request)
        if (typeof body.sessionId !== 'string' || body.sessionId === '') {
          sendJson(response, 400, { error: 'sessionId must be a non-empty string' })
          return
        }
        sendJson(response, 200, { activations: await activations.deleteConversation(body.sessionId) })
        return
      }
      if (url.pathname.startsWith('/api/atelier/activations/') && request.method === 'POST') {
        const rest = url.pathname.slice('/api/atelier/activations/'.length)
        const slash = rest.indexOf('/')
        if (slash === -1) {
          sendJson(response, 404, { error: 'activation action not found' })
          return
        }
        const id = decodeURIComponent(rest.slice(0, slash))
        const action = rest.slice(slash + 1)
        if (id === '') {
          sendJson(response, 400, { error: 'activation id must be non-empty' })
          return
        }
        if (action === 'promote') {
          sendJson(response, 200, { activation: await activations.promote(id) })
          return
        }
        if (action === 'remove') {
          sendJson(response, 200, { activation: await activations.remove(id) })
          return
        }
        if (action === 'rollback') {
          sendJson(response, 200, { activation: await activations.rollback(id) })
          return
        }
        sendJson(response, 404, { error: 'activation action not found' })
        return
      }
      if (url.pathname === '/api/atelier/intent' && request.method === 'POST') {
        const body = await readJson(request)
        if (typeof body.message !== 'string' || body.message.trim() === '') {
          sendJson(response, 400, { error: 'message must be a non-empty string' })
          return
        }
        const context = typeof body.context === 'string' && body.context !== '' ? body.context : undefined
        const resolved = await capabilities.resolve(body.message.trim(), context)
        if (resolved.kind === 'act') {
          const capability = capabilityOfAction(resolved.action)
          if (capability === undefined || !(await isActivated(capability.manifest.id, harness.sessionId))) {
            const live = await activations.list({ status: 'active' })
            const activeIds = new Set(live
              .filter((record) => (record.scope === 'conversation' && record.target === harness.sessionId)
                || (record.scope === 'home' && record.target === 'local')
                || (record.scope === 'application' && record.target === 'application'))
              .map((record) => record.capabilityId))
            sendJson(response, 200, {
              kind: 'unsupported',
              closest: [...activeIds].slice(0, 2),
            })
            return
          }
        }
        sendJson(response, 200, resolved)
        return
      }
      if (url.pathname === '/api/atelier/action' && request.method === 'POST') {
        const body = await readJson(request)
        if (typeof body.actionId !== 'string' || body.actionId === '') {
          sendJson(response, 400, { error: 'actionId must be a non-empty string' })
          return
        }
        const args = typeof body.args === 'object' && body.args !== null ? body.args as Record<string, unknown> : {}
        const capability = capabilityOfAction(body.actionId)
        if (capability === undefined) {
          sendJson(response, 404, { error: `action "${body.actionId}" is not loaded` })
          return
        }
        let invokeOptions: { stateNamespace?: string; preview?: boolean; activationId?: string } | undefined
        if (typeof body.activationId === 'string' && body.activationId !== '') {
          const activation = await activations.get(body.activationId)
          if (activation === undefined) {
            sendJson(response, 404, { error: `activation "${body.activationId}" not found` })
            return
          }
          if (activation.capabilityId !== capability.manifest.id) {
            sendJson(response, 409, { error: 'activation does not belong to this capability' })
            return
          }
          if (activation.scope === 'conversation' && activation.target !== harness.sessionId) {
            sendJson(response, 409, { error: 'activation belongs to another conversation' })
            return
          }
          if (activation.scope === 'home' && activation.target !== 'local') {
            sendJson(response, 409, { error: 'home activation target is invalid' })
            return
          }
          if (activation.scope === 'application' && activation.target !== 'application') {
            sendJson(response, 409, { error: 'application activation target is invalid' })
            return
          }
          if (activation.packageHash !== await capabilityHash(capability)) {
            sendJson(response, 409, { error: 'activation package content no longer matches the loaded capability' })
            return
          }
          if (activation.status === 'inactive') {
            sendJson(response, 409, { error: 'activation is not active' })
            return
          }
          if (activation.status === 'preview') {
            invokeOptions = { preview: true, stateNamespace: activation.stateNamespace, activationId: activation.id }
          } else {
            invokeOptions = { activationId: activation.id }
          }
        } else if (!(await isActivated(capability.manifest.id, harness.sessionId))) {
          sendJson(response, 403, { error: `capability "${capability.manifest.id}" is not active for this session` })
          return
        } else {
          const active = await activeActivationFor(capability.manifest.id, harness.sessionId)
          if (active !== undefined && active.packageHash !== await capabilityHash(capability)) {
            sendJson(response, 409, { error: 'active capability content no longer matches its activation' })
            return
          }
        }
        const expectedVersion = typeof body.expectedVersion === 'number' && Number.isInteger(body.expectedVersion)
          ? body.expectedVersion
          : undefined
        sendJson(response, 200, await capabilities.invoke(body.actionId, args, 'user', harness.sessionId, expectedVersion, invokeOptions))
        return
      }
      if (url.pathname === '/api/atelier/confirm' && request.method === 'POST') {
        const body = await readJson(request)
        if (typeof body.token !== 'string' || body.token === '') {
          sendJson(response, 400, { error: 'token must be a non-empty string' })
          return
        }
        const confirmation = await capabilities.confirm(body.token, 'user', async (pending) => {
          if (pending.activationId === undefined) return true
          const activation = await activations.get(pending.activationId)
          if (activation === undefined) return false
          if (activation.capabilityId !== pending.capabilityId) return false
          if (activation.status !== 'active' && activation.status !== 'preview') return false
          if (activation.scope === 'conversation' && activation.target !== harness.sessionId) return false
          return true
        })
        sendJson(response, 200, confirmation)
        return
      }
      if (url.pathname.startsWith('/atelier/capabilities/') && url.pathname.endsWith('/client.mjs')) {
        const segments = url.pathname.split('/')
        const dir = segments[3]
        if (dir === undefined || dir === '' || dir.includes('..')) {
          sendJson(response, 400, { error: 'bad capability directory' })
          return
        }
        const file = join(home, 'capabilities', decodeURIComponent(dir), 'client.mjs')
        const body = await readFile(file).catch(() => undefined)
        if (body === undefined) {
          sendJson(response, 404, { error: 'client module not found' })
          return
        }
        response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
        response.end(body)
        return
      }
      if (url.pathname.startsWith('/api/')) {
        await api.handle(request, response)
        return
      }
      const raw = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)
      const target = resolve(dist, `.${raw}`)
      if (!target.startsWith(dist)) {
        response.writeHead(403).end('forbidden')
        return
      }
      const info = await stat(target).catch(() => undefined)
      const file = info?.isFile() ? target : join(dist, 'index.html')
      const body = await readFile(file).catch(() => undefined)
      if (body === undefined) {
        response.writeHead(404).end('not found')
        return
      }
      response.writeHead(200, {
        'content-type': MIME[extname(file)] ?? 'application/octet-stream',
        'cache-control': file.endsWith('index.html') ? 'no-store' : 'public, max-age=60',
      })
      response.end(body)
    } catch (error) {
      if (!response.headersSent) {
        response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        response.end(JSON.stringify({ error: describe(error) }))
      } else {
        response.end()
      }
    }
  })

  await new Promise<void>((resolveListen) => {
    server.listen(options.port ?? 4175, '127.0.0.1', resolveListen)
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : (options.port ?? 4175)
  return {
    url: `http://127.0.0.1:${port}`,
    sessionId: harness.sessionId,
    close: async () => {
      await new Promise<void>((done) => server.close(() => done()))
      await harness.dispose()
    },
  }
}
