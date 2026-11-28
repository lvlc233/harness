/**
 * 最小 Web host：HTTP 提供单页聊天与 `/api/*`，SSE 推送增量。
 *
 * 本机单用户：可选 Bearer token；`SessionHost` 在已打开的会话间切换，但同一
 * 时刻只处理一条消息，并发 POST 返回 409。
 * 流式事件复用 loop/delta 与 record/append，不新增核心概念。
 *
 * @module @new-harness/web/server
 */

import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DEFAULT_ROUTE, createHarness } from '@new-harness/base'
import { readDefaultChildPreset, writeDefaultChildPreset } from '@new-harness/subagent-local'
import type { Harness, HarnessOptions } from '@new-harness/base'
import { createApprovalBroker, createHarnessApi } from '@new-harness/host-api'
import type { FilePayload, TreePayload } from '@new-harness/host-api'
import { createTokenAuth, tokenFromUrl } from '@new-harness/auth'
import { SessionHost } from '@new-harness/host-sessions'
import { projectTurns } from '@new-harness/session-projection'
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

/** 新前端构建产物目录；缺失时回落到内联页面。 */
const DIST_DIR = new URL('../../client/dist/', import.meta.url)

/** 目录列表最多返回的条目数；超出时置 `truncated`。 */
const MAX_TREE_ENTRIES = 2000

/** 可读取的文本文件上限：1 MiB。 */
const MAX_FILE_BYTES = 1024 * 1024

/** UI 插件模块目录，位于 harness home 下。 */
const UI_PLUGINS_DIRNAME = 'ui-plugins'

/** `/ui-plugins/` 的路径前缀。 */
const UI_PLUGINS_PREFIX = '/ui-plugins/'

/** `/ui-plugins/` 的发现端点。 */
const UI_PLUGINS_INDEX = `${UI_PLUGINS_PREFIX}index.json`

/** 允许直服的 UI 插件模块扩展名。 */
const UI_PLUGIN_EXTENSIONS: ReadonlySet<string> = new Set(['.js', '.mjs'])

/** UI 插件模块的 content-type；浏览器按 ES module 加载。 */
const UI_PLUGIN_CONTENT_TYPE = 'text/javascript; charset=utf-8'

/** 一个可被浏览器 import 的 UI 插件模块。 */
interface UiPluginModule {
  readonly name: string
  readonly url: string
}

/** 静态文件按扩展名的 content-type。 */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

/**
 * 找到新前端产物目录与入口。
 * @returns 真实目录与入口 HTML；产物缺失时为 undefined。
 */
async function findDist(): Promise<{ dir: string; index: string } | undefined> {
  try {
    const dir = await realpath(DIST_DIR)
    return { dir, index: await readFile(join(dir, 'index.html'), 'utf8') }
  } catch {
    return undefined
  }
}

/**
 * 把相对 cwd 的路径解析成真实绝对路径，并拒绝逃逸到 cwd 之外。
 * @param cwd - 工作目录。
 * @param path - 请求里的相对路径；`''` 表示 cwd 本身。
 * @returns 真实绝对路径。
 */
async function resolveInside(cwd: string, path: string): Promise<string> {
  const root = await realpath(cwd)
  const target = await realpath(resolve(root, path))
  const rel = relative(root, target)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`path escapes cwd: ${path}`)
  }
  return target
}

/**
 * 列出一层目录；条目超过上限时截断。
 * @param cwd - 工作目录。
 * @param path - 相对路径。
 * @returns 条目与截断标记。
 */
async function listDirectory(cwd: string, path: string): Promise<TreePayload> {
  const directory = await resolveInside(cwd, path)
  const info = await stat(directory)
  if (!info.isDirectory()) throw new Error(`not a directory: ${path}`)
  const dirents = (await readdir(directory, { withFileTypes: true }))
    .sort((left, right) => left.name.localeCompare(right.name))
  const base = path.replace(/\\/g, '/').replace(/\/+$/, '')
  const prefix = base === '' || base === '.' ? '' : `${base}/`
  return {
    entries: dirents.slice(0, MAX_TREE_ENTRIES).map((entry) => ({
      name: entry.name,
      path: `${prefix}${entry.name}`,
      directory: entry.isDirectory(),
      link: entry.isSymbolicLink(),
    })),
    truncated: dirents.length > MAX_TREE_ENTRIES,
  }
}

/**
 * 读取 cwd 内的一个文本文件。
 * @param cwd - 工作目录。
 * @param path - 相对路径。
 * @returns 文件文本。
 */
async function readTextFile(cwd: string, path: string): Promise<FilePayload> {
  const file = await resolveInside(cwd, path)
  const info = await stat(file)
  if (!info.isFile()) throw new Error(`not a regular file: ${path}`)
  if (info.size > MAX_FILE_BYTES) throw new Error(`file too large: ${path}`)
  return { text: await readFile(file, 'utf8') }
}

/**
 * 服务产物目录里的一个静态文件。
 * @param root - 产物目录的真实绝对路径。
 * @param pathname - 已解码的请求路径。
 * @param response - 响应。
 * @returns 是否已写出响应。
 */
async function serveStatic(root: string, pathname: string, response: ServerResponse): Promise<boolean> {
  try {
    const target = await realpath(resolve(root, `.${pathname}`))
    const rel = relative(root, target)
    // 入口页在这里不直接放行，交给带鉴权的页面分支。
    if (rel === 'index.html' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
    const info = await stat(target)
    if (!info.isFile()) return false
    const body = await readFile(target)
    response.writeHead(200, {
      'content-type': CONTENT_TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream',
      'content-length': body.byteLength,
      'cache-control': 'no-cache',
    })
    response.end(body)
    return true
  } catch {
    return false
  }
}

/**
 * 列出插件目录里可加载的模块。
 * @param root - 插件目录的绝对路径。
 * @returns 按文件名升序的模块；目录缺失或不可读时为空。
 */
async function listUiPlugins(root: string): Promise<UiPluginModule[]> {
  try {
    const dirents = await readdir(root, { withFileTypes: true })
    return dirents
      .filter((entry) => entry.isFile() && UI_PLUGIN_EXTENSIONS.has(extname(entry.name).toLowerCase()))
      .map((entry) => ({ name: entry.name, url: `${UI_PLUGINS_PREFIX}${encodeURIComponent(entry.name)}` }))
      .sort((left, right) => left.name.localeCompare(right.name))
  } catch {
    return []
  }
}

/**
 * 服务 `/ui-plugins/` 下的一次请求。
 * @param root - 插件目录的绝对路径。
 * @param pathname - 已解码的请求路径。
 * @param response - 响应。
 * @returns 是否已写出响应。
 */
async function serveUiPlugin(root: string, pathname: string, response: ServerResponse): Promise<boolean> {
  if (pathname === UI_PLUGINS_INDEX) {
    const body = Buffer.from(JSON.stringify({ plugins: await listUiPlugins(root) }), 'utf8')
    response.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': body.byteLength,
    })
    response.end(body)
    return true
  }
  if (!pathname.startsWith(UI_PLUGINS_PREFIX)) return false
  const name = pathname.slice(UI_PLUGINS_PREFIX.length)
  // 只放行目录下的一层 .js/.mjs 普通文件：`..`、子目录、绝对路径都在这里挡掉。
  if (name === '' || name === '.' || name === '..') return false
  if (name.includes('/') || name.includes('\\')) return false
  if (!UI_PLUGIN_EXTENSIONS.has(extname(name).toLowerCase())) return false
  try {
    const target = resolve(root, name)
    const rel = relative(root, target)
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
    // lstat 不跟随符号链接：目录、符号链接等非普通文件一律不服务。
    const info = await lstat(target)
    if (!info.isFile()) return false
    const body = await readFile(target)
    response.writeHead(200, {
      'content-type': UI_PLUGIN_CONTENT_TYPE,
      'content-length': body.byteLength,
    })
    response.end(body)
    return true
  } catch {
    return false
  }
}

/**
 * 启动 Web host：组装 harness、挂载 API、服务单页。
 * @param options - 端口、目录、模型与会话选项。
 * @returns 地址与关闭函数。
 */
export async function startWebHost(options: WebHostOptions = {}): Promise<WebHost> {
  const cwd = options.cwd ?? process.cwd()
  const route = options.route ?? DEFAULT_ROUTE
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
    status: () => ({
      schemaVersion: 1,
      sessionId: sessionHost.active.sessionId,
      home: initial.home,
      cwd,
      model: route.model,
      provider: route.provider,
      accepting: true,
      closing: false,
      storageHealthy: true,
    }),
    models: () => ({
      schemaVersion: 1,
      default: { model: route.model, provider: route.provider },
      primaryRoutes: [{ name: 'primary', model: route.model, provider: route.provider }],
    }),
    history: () => projectTurns(sessionHost.active.record.events()),
    tree: (path) => listDirectory(cwd, path),
    file: (path) => readTextFile(cwd, path),
  })

  const dist = await findDist()
  const uiPlugins = join(initial.home, UI_PLUGINS_DIRNAME)

  /**
   * 发送客户端页面；页面本身需要鉴权。
   * @param request - 请求。
   * @param response - 响应。
   * @param html - 页面内容。
   */
  const sendPage = (request: IncomingMessage, response: ServerResponse, html: string): void => {
    if (!authorized(request)) {
      response.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('unauthorized\n')
      return
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(html)
  }

  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      const url = request.url ?? '/'
      if (url.startsWith('/api/')) {
        await api.handle(request, response)
        return
      }
      let pathname: string | undefined
      try {
        pathname = decodeURIComponent(new URL(url, 'http://localhost').pathname)
      } catch {
        pathname = undefined
      }
      // UI 插件模块不依赖前端产物，也不要求 token；必须在 SPA 回落之前应答。
      if (pathname !== undefined && (pathname === '/ui-plugins' || pathname.startsWith(UI_PLUGINS_PREFIX))) {
        if (request.method === 'GET' && await serveUiPlugin(uiPlugins, pathname, response)) return
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('not found')
        return
      }
      if (dist !== undefined) {
        if (pathname === undefined) {
          response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
          response.end('bad request\n')
          return
        }
        if (request.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
          sendPage(request, response, dist.index)
          return
        }
        if (request.method === 'GET' && await serveStatic(dist.dir, pathname, response)) return
        // 其它 GET 路径回落入口页（SPA）。
        if (request.method === 'GET') {
          sendPage(request, response, dist.index)
          return
        }
      } else {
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
          sendPage(request, response, PAGE)
          return
        }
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
