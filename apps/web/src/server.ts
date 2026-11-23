/**
 * 最小 Web host：一个 agent 会话，HTTP 提供单页聊天，SSE 推送增量。
 *
 * 只面向本机单会话：没有鉴权、多用户、并发会话；同一时刻只处理一条消息。
 * 流式事件复用 loop/delta 与 record/append，不新增核心概念。
 *
 * @module @new-harness/web/server
 */

import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHarness } from '@new-harness/base'
import type { Harness, HarnessOptions } from '@new-harness/base'
import { createHarnessApi } from '@new-harness/host-api'
import { createTokenAuth, tokenFromUrl } from '@new-harness/auth'
import { SessionHost } from '@new-harness/host-sessions'
import { listSessions } from '@new-harness/session-persistence-jsonl'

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

/** 单页聊天界面。 */

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>new-harness</title>
<style>
  :root { color-scheme: dark; font: 14px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; }
  body { margin: 0; background: #111; color: #ddd; }
  main { max-width: 860px; margin: 0 auto; padding: 16px; }
  #log { white-space: pre-wrap; min-height: 60vh; border-bottom: 1px solid #333; padding-bottom: 12px; }
  .user { color: #9cdcfe; }
  .assistant { color: #dcdcaa; }
  .tool { color: #808080; }
  .error { color: #f48771; }
  form { display: flex; gap: 8px; padding-top: 12px; }
  #attachRow { display: flex; gap: 8px; padding-top: 12px; }
  select { background: #1b1b1b; color: #ddd; border: 1px solid #333; padding: 4px; max-width: 240px; }
  textarea { flex: 1; min-height: 60px; background: #1b1b1b; color: #ddd; border: 1px solid #333; padding: 8px; }
  button { background: #264f78; color: #fff; border: 0; padding: 0 16px; cursor: pointer; }
  button:disabled { opacity: 0.5; cursor: default; }
</style>
</head>
<body>
<main>
  <div id="log"></div>
  <div id="attachRow">
    <select id="sessions" aria-label="Session"></select>
    <input type="file" id="file">
    <button id="attach" type="button">Attach</button>
    <button id="newSession" type="button">New session</button>
  </div>
  <form id="form">
    <textarea id="input" placeholder="Message (Ctrl+Enter to send)"></textarea>
    <button id="send" type="submit">Send</button>
  </form>
</main>
<script>
const log = document.getElementById('log')
const form = document.getElementById('form')
const input = document.getElementById('input')
const send = document.getElementById('send')
const fileInput = document.getElementById('file')
const attach = document.getElementById('attach')
const sessionSelect = document.getElementById('sessions')
let currentSession = null
const token = new URLSearchParams(location.search).get('token')
function apiFetch(url, options) {
  const headers = new Headers(options?.headers ?? {})
  if (token !== null) headers.set('authorization', 'Bearer ' + token)
  return fetch(url, { ...options, headers })
}
function append(className, text) {
  const span = document.createElement('span')
  span.className = className
  span.textContent = text
  log.append(span)
  window.scrollTo(0, document.body.scrollHeight)
}
form.addEventListener('submit', async (event) => {
  event.preventDefault()
  const message = input.value.trim()
  if (message === '') return
  input.value = ''
  send.disabled = true
  append('user', '\\n> ' + message + '\\n')
  try {
    const response = await apiFetch('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message }),
    })
    if (!response.ok) {
      append('error', 'HTTP ' + response.status + '\\n')
      return
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index
      while ((index = buffer.indexOf('\\n\\n')) >= 0) {
        const block = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        let event = 'message'
        let data = ''
        for (const line of block.split('\\n')) {
          if (line.startsWith('event: ')) event = line.slice(7)
          else if (line.startsWith('data: ')) data += line.slice(6)
        }
        if (data === '') continue
        const payload = JSON.parse(data)
        if (event === 'delta') append('assistant', payload.text)
        else if (event === 'tool') append('tool', '\\n[tool] ' + payload.name + '\\n')
        else if (event === 'tool-result') append(payload.isError ? 'error' : 'tool', '[tool result] ' + payload.content + '\\n')
        else if (event === 'error') append('error', '\\n[error] ' + payload.message + '\\n')
        else if (event === 'done') append('assistant', '\\n')
      }
    }
  } finally {
    send.disabled = false
    input.focus()
  }
})
attach.addEventListener('click', async () => {
  const file = fileInput.files[0]
  if (!file) return
  attach.disabled = true
  try {
    const response = await apiFetch('/api/attach?name=' + encodeURIComponent(file.name), { method: 'POST', body: file })
    const data = await response.json()
    if (!response.ok) {
      append('error', '\\n[attach] ' + data.error + '\\n')
      return
    }
    const prefix = input.value.length === 0 || input.value.endsWith('\\n') ? '' : '\\n'
    input.value += prefix + '[attached: ' + data.path + ']\\n'
    fileInput.value = ''
    input.focus()
  } finally {
    attach.disabled = false
  }
})
const newSession = document.getElementById('newSession')
newSession.addEventListener('click', async () => {
  newSession.disabled = true
  try {
    const response = await apiFetch('/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    const data = await response.json()
    if (!response.ok) {
      append('error', '\\n[new session] ' + data.error + '\\n')
      return
    }
    currentSession = data.sessionId
    log.textContent = ''
    append('tool', '[session] ' + data.sessionId + '\\n')
    await refreshSessions(data.sessionId)
    input.focus()
  } finally {
    newSession.disabled = false
  }
})
async function refreshSessions(selected) {
  try {
    const response = await apiFetch('/api/sessions')
    const data = await response.json()
    if (!response.ok) return
    sessionSelect.textContent = ''
    for (const session of data.sessions) {
      const option = document.createElement('option')
      option.value = session.id
      option.textContent = session.title || session.preview || session.id
      sessionSelect.append(option)
    }
    if (selected) sessionSelect.value = selected
  } catch {
    // 列表失败不影响聊天
  }
}
async function refreshCurrent() {
  try {
    const response = await apiFetch('/api/session')
    const data = await response.json()
    if (!response.ok) return
    currentSession = data.sessionId
    await refreshSessions(data.sessionId)
  } catch {
    // 同上
  }
}
sessionSelect.addEventListener('change', async () => {
  const target = sessionSelect.value
  if (target === currentSession) return
  sessionSelect.disabled = true
  try {
    const response = await apiFetch('/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: target }),
    })
    const data = await response.json()
    if (!response.ok) {
      append('error', '\\n[switch] ' + data.error + '\\n')
      sessionSelect.value = currentSession || ''
      return
    }
    currentSession = data.sessionId
    log.textContent = ''
    append('tool', '[session] ' + data.sessionId + '\\n')
    input.focus()
  } finally {
    sessionSelect.disabled = false
  }
})
void refreshCurrent()
input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) form.requestSubmit()
})
input.focus()
</script>
</body>
</html>`

/**
 * 启动 Web host：组装 harness、挂载 API、服务单页。
 * @param options - 端口、目录、模型与会话选项。
 * @returns 地址与关闭函数。
 */
export async function startWebHost(options: WebHostOptions = {}): Promise<WebHost> {
  const cwd = options.cwd ?? process.cwd()
  const approve = options.approve ?? (async () => options.yes === true)
  const initial: Harness = await createHarness({ ...options, cwd, approve })
  const { sessionId: _sessionId, resume: _resume, title: _title, ...baseOptions } = options
  const sessionHost = new SessionHost({
    initial,
    create: async (sessionId) => createHarness({
      ...baseOptions,
      cwd,
      approve,
      ...(sessionId === undefined ? {} : { sessionId }),
    }),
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
    switchSession: async (sessionId) => {
      const next = await sessionHost.switch(sessionId)
      return { sessionId: next.sessionId }
    },
  })

  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      const url = request.url ?? '/'
      const isPage = request.method === 'GET' && (url === '/' || url.startsWith('/?') || url === '/index.html')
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
