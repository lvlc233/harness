/**
 * Atelier host：从零组装的 capability-first 宿主入口。
 *
 * 只使用基础设施包（base / host-api / session persistence），不 import 旧
 * apps/web 或旧 client-ui；静态产物来自 apps/atelier/dist。
 */
import { createServer } from 'node:http'
import { readFile, stat, unlink } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { createHarness, type Harness } from '@new-harness/base'
import { createApprovalBroker, createHarnessApi } from '@new-harness/host-api'
import { listSessions } from '@new-harness/session-persistence-jsonl'
import { createCapabilityRuntime } from '@new-harness/capability-runtime'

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
  const capabilities = await createCapabilityRuntime({
    root: join(home, 'capabilities'),
    stateRoot: join(home, 'capability-state'),
    harness: () => harness,
  })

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
    status,
    listSessions: () => listSessions(home),
    switchSession: async (target) => {
      if (target.sessionId === undefined || target.sessionId === '') {
        throw new Error('switchSession requires sessionId')
      }
      const next = await createHarness({
        home,
        cwd,
        sessionId: target.sessionId,
        resume: true,
        ...(target.mode === undefined ? {} : { mode: target.mode }),
      })
      const previous = harness
      harness = next
      await previous.dispose()
      return { sessionId: next.sessionId }
    },
    clearSessions: async () => {
      const rows = await listSessions(home)
      const fresh = await createHarness({ home, cwd })
      const previous = harness
      harness = fresh
      await previous.dispose()
      let removed = 0
      for (const row of rows) {
        if (row.id === fresh.sessionId) continue
        try {
          await unlink(join(home, 'sessions', `${row.id}.jsonl`))
          removed += 1
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
      return { removed, sessionId: fresh.sessionId }
    },
  })

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    try {
      if (url.pathname === '/api/atelier/catalog') {
        sendJson(response, 200, {
          capabilities: capabilities.catalog.map((entry) => ({
            id: entry.manifest.id,
            title: entry.manifest.title,
            description: entry.manifest.description,
            actions: entry.manifest.actions.map((action) => ({ id: action.id, title: action.title, description: action.description })),
            surfaces: entry.manifest.surfaces ?? [],
          })),
        })
        return
      }
      if (url.pathname === '/api/atelier/intent' && request.method === 'POST') {
        const body = await readJson(request)
        if (typeof body.message !== 'string' || body.message.trim() === '') {
          sendJson(response, 400, { error: 'message must be a non-empty string' })
          return
        }
        const context = typeof body.context === 'string' && body.context !== '' ? body.context : undefined
        sendJson(response, 200, await capabilities.resolve(body.message.trim(), context))
        return
      }
      if (url.pathname === '/api/atelier/action' && request.method === 'POST') {
        const body = await readJson(request)
        if (typeof body.actionId !== 'string' || body.actionId === '') {
          sendJson(response, 400, { error: 'actionId must be a non-empty string' })
          return
        }
        const args = typeof body.args === 'object' && body.args !== null ? body.args as Record<string, unknown> : {}
        sendJson(response, 200, await capabilities.invoke(body.actionId, args, 'user', harness.sessionId))
        return
      }
      if (url.pathname === '/api/atelier/profile') {
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        response.end(JSON.stringify({
          sessionId: harness.sessionId,
          profile: {
            id: harness.mode.id,
            title: harness.mode.id,
            description: harness.mode.description ?? '',
            organization: harness.mode.organization.kind,
          },
          planning: harness.planning,
        }))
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
