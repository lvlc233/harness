/**
 * 最小 Web host：HTTP 提供单页聊天与 `/api/*`，SSE 推送增量。
 *
 * 本机单用户：可选 Bearer token；`SessionHost` 在已打开的会话间切换，但同一
 * 时刻只处理一条消息，并发 POST 返回 409。
 * 流式事件复用 loop/delta 与 record/append，不新增核心概念。
 *
 * @module @new-harness/web/server
 */

import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHarness } from '@new-harness/base'
import { readDefaultChildPreset, writeDefaultChildPreset } from '@new-harness/subagent-local'
import type { Harness, HarnessOptions } from '@new-harness/base'
import { createApprovalBroker, createHarnessApi } from '@new-harness/host-api'
import { createTokenAuth, tokenFromUrl } from '@new-harness/auth'
import { SessionHost } from '@new-harness/host-sessions'
import { listSessions } from '@new-harness/session-persistence-jsonl'
import { deletePreset, loadPresets, readPresetFile, writePreset } from '@new-harness/preset'

/** `startWebHost()` 的选项。 */
export interface WebHostOptions extends HarnessOptions {
  /** 监听端口；默认 4173，0 表示随机端口。 */
  readonly port?: number
  /** 监听地址；默认 127.0.0.1。 */
  readonly host?: string
  /** 没有交互审批时允许 shell 命令；默认拒绝。 */
  readonly yes?: boolean
  /** Bearer token；缺省读 `HARNESS_WEB_TOKEN`。 */
  readonly token?: string
}

/** 一个运行中的 Web host。 */
export interface WebHost {
  /** 根地址。 */
  readonly url: string
  /** 当前会话 id。 */
  readonly sessionId: string
  /** 停止 HTTP 服务并释放 harness。 */
  close(): Promise<void>
}

/** 单页聊天界面；客户端产物独立于服务端代码。 */
const PAGE = await readFile(new URL('./client.html', import.meta.url), 'utf8')
const CLIENT_JS = await readFile(new URL('./client.js', import.meta.url), 'utf8')
const CLIENT_CSS = await readFile(new URL('./client.css', import.meta.url), 'utf8')


/**
 * 启动 Web host：组装 harness、挂载 API、服务单页。
 * @param options - 端口、目录、模型与会话选项。
 * @returns 地址与关闭函数。
 */
export async function startWebHost(options: WebHostOptions = {}): Promise<WebHost> {
  const cwd = options.cwd ?? process.cwd()
  const approvalBroker = createApprovalBroker()
  const { sessionId: _sessionId, resume: _resume, title: _title, ...baseOptions } = options
  const build = async (
    target: { sessionId?: string; preset?: string },
    source: WebHostOptions = baseOptions,
  ): Promise<Harness> => {
    let sessionId: string | undefined
    const approve = options.approve
      ?? (options.yes === true
        ? async () => true
        : async (request: { command: string; cwd: string }) => approvalBroker.ask({
          kind: 'command',
          command: request.command,
          cwd: request.cwd,
          ...(sessionId === undefined ? {} : { sessionId }),
        }))
    const harness = await createHarness({
      ...source,
      cwd,
      approve,
      ...(target.sessionId === undefined ? {} : { sessionId: target.sessionId }),
      ...(target.preset === undefined ? {} : { preset: target.preset }),
    })
    sessionId = harness.sessionId
    return harness
  }
  const initial: Harness = await build({}, options)
  const sessionHost = new SessionHost({
    initial,
    create: async (target) => build(target),
  })
  const auth = createTokenAuth({ ...(options.token === undefined ? {} : { token: options.token }) })
  const authorized = (request: IncomingMessage): boolean => {
    if (auth === undefined) return true
    if (auth.check(request.headers.authorization)) return true
    const query = tokenFromUrl(request.url)
    return query !== undefined && auth.check(`Bearer ${query}`)
  }
  const api = createHarnessApi({
    harness: () => sessionHost.active,
    cwd,
    authorize: authorized,
    listSessions: () => listSessions(initial.home),
    listModes: async () => (await loadPresets(initial.home)).map((preset) => ({
      name: preset.name,
      ...(preset.description === undefined ? {} : { description: preset.description }),
    })),
    switchSession: async (target) => {
      const next = await sessionHost.switch(target)
      return { sessionId: next.sessionId }
    },
    approvalBroker,
    harnessFor: (sessionId) => sessionHost.get(sessionId),
    listSubagents: () => sessionHost.active.ctx.subagents.list().map((activation) => ({
      childId: String(activation.childId),
      parentId: String(activation.parentId),
      name: activation.name,
      depth: activation.depth,
      ...(activation.preset === undefined ? {} : { preset: activation.preset }),
    })),
    stopSubagent: (childId) => sessionHost.active.ctx.subagents.stop(childId),
    childMode: async () => {
      const defaultPreset = await readDefaultChildPreset(initial.home)
      return defaultPreset === undefined ? {} : { defaultPreset }
    },
    setChildMode: (preset) => writeDefaultChildPreset(initial.home, preset),
    readMode: async (name) => {
      try {
        return { name, content: await readPresetFile(initial.home, name) }
      } catch {
        return undefined
      }
    },
    saveMode: async (name, content) => ({ name: (await writePreset(initial.home, name, content)).name }),
    deleteMode: (name) => deletePreset(initial.home, name),
    reloadPlugin: async (name) => await sessionHost.active.ctx.pluginHost.reload(name),
    disablePlugin: async (name) => { await sessionHost.active.ctx.pluginHost.disable(name); return sessionHost.active.ctx.pluginHost.list().find((plugin) => plugin.name === name) },
    enablePlugin: async (name) => await sessionHost.active.ctx.pluginHost.enable(name),
    listPlugins: () => sessionHost.active.ctx.pluginHost.list().map((plugin) => ({
      name: plugin.name,
      ...(plugin.version === undefined ? {} : { version: plugin.version }),
      ...(plugin.status === undefined ? {} : { status: plugin.status }),
      ...(plugin.error === undefined ? {} : { error: plugin.error }),
    })),
  })

  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      const url = request.url ?? '/'
      const isPage = request.method === 'GET' && (url === '/' || url.startsWith('/?') || url === '/index.html')
      if (request.method === 'GET' && url === '/client.js') {
        response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
        response.end(CLIENT_JS)
        return
      }
      if (request.method === 'GET' && url === '/client.css') {
        response.writeHead(200, { 'content-type': 'text/css; charset=utf-8' })
        response.end(CLIENT_CSS)
        return
      }
      if (isPage) {
        if (!authorized(request)) {
          response.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
          response.end('unauthorized\n')
          return
        }
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        response.end(PAGE)
        return
      }
      if (url.startsWith('/api/')) {
        await api.handle(request, response)
        return
      }
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('not found')
    } catch (error) {
      if (!response.headersSent) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      } else {
        response.end()
      }
    }
  }

  const server = createServer((request, response) => {
    void handler(request, response)
  })
  const port = options.port ?? 4173
  const host = options.host ?? '127.0.0.1'
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve())
  })
  const address = server.address()
  const actualPort = typeof address === 'object' && address !== null ? address.port : port
  return {
    url: `http://${host}:${actualPort}`,
    sessionId: initial.sessionId,
    close: async (): Promise<void> => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await sessionHost.dispose()
    },
  }
}
