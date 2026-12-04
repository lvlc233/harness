/**
 * 最小 LSP 客户端：按 `<home>/lsp.json` 启动语言服务器，提供 hover、definition、
 * diagnostics 三个工具。
 *
 * 只实现 Content-Length 分帧、initialize/didOpen 与三个请求；不做补全、重命名、
 * 代码操作或服务器能力协商。文件内容经 `ctx.fs` 读取：路径限制、大小上限与
 * provider 的根语义都走同一套，不再直接 `node:fs`。
 *
 * @module @new-harness/lsp
 */

import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context } from 'cordis'
import type { FsService } from '@new-harness/fs'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** 一个语言服务器配置。 */
export interface LspServerConfig {
  /** 名字，仅用于错误信息。 */
  readonly name: string
  /** 启动命令。 */
  readonly command: string
  /** 参数。 */
  readonly args?: readonly string[]
  /** 负责的扩展名（含点）；缺省匹配所有文件。 */
  readonly extensions?: readonly string[]
  /** 启动目录。 */
  readonly cwd?: string
}

/** 一个语言服务器连接。 */
interface ServerConnection {
  readonly config: LspServerConfig
  readonly client: LspClient
}

/** 诊断条目。 */
interface Diagnostic {
  readonly message?: string
  readonly severity?: number
  readonly range?: { readonly start?: { readonly line?: number; readonly character?: number } }
}

/** 挂起的请求。 */
interface Pending {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: NodeJS.Timeout
}

/** 请求超时。 */
const REQUEST_TIMEOUT_MS = 10_000

/** 诊断等待上限。 */
const DIAGNOSTICS_WAIT_MS = 1_500

/**
 * 读取 `<home>/lsp.json`。
 * @param home - harness home。
 * @returns 服务器配置；没有文件时为空。
 */
export async function loadLspConfig(home: string): Promise<readonly LspServerConfig[]> {
  const path = join(home, 'lsp.json')
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze([])
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`lsp config "${path}" is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  const servers = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { servers?: unknown }).servers)
      ? (parsed as { servers: unknown[] }).servers
      : undefined
  if (servers === undefined) throw new Error(`lsp config "${path}" must be an array or { "servers": [] }`)
  return Object.freeze(servers.map((server, index) => {
    if (typeof server !== 'object' || server === null) throw new Error(`lsp server ${index} must be an object`)
    const value = server as Record<string, unknown>
    if (typeof value.name !== 'string' || value.name.length === 0) throw new Error(`lsp server ${index} needs a name`)
    if (typeof value.command !== 'string' || value.command.length === 0) {
      throw new Error(`lsp server "${value.name}" needs a command`)
    }
    if (value.args !== undefined && (!Array.isArray(value.args) || value.args.some((item) => typeof item !== 'string'))) {
      throw new Error(`lsp server "${value.name}" args must be strings`)
    }
    if (
      value.extensions !== undefined
      && (!Array.isArray(value.extensions) || value.extensions.some((item) => typeof item !== 'string'))
    ) {
      throw new Error(`lsp server "${value.name}" extensions must be strings`)
    }
    return {
      name: value.name,
      command: value.command,
      ...(value.args === undefined ? {} : { args: value.args as string[] }),
      ...(value.extensions === undefined ? {} : { extensions: value.extensions as string[] }),
      ...(value.cwd === undefined ? {} : { cwd: String(value.cwd) }),
    }
  }))
}

/** 一条 stdio LSP 连接。 */
class LspClient {
  readonly config: LspServerConfig
  private child: ChildProcessWithoutNullStreams | undefined
  private nextId = 1
  private buffer = Buffer.alloc(0)
  private readonly pending = new Map<number, Pending>()
  private readonly diagnostics = new Map<string, readonly Diagnostic[]>()
  private readonly opened = new Set<string>()

  constructor(config: LspServerConfig) {
    this.config = config
  }

  /**
   * 启动服务器并完成 initialize。
   * @param root - 工作目录，作为 rootUri。
   */
  async start(root: string): Promise<void> {
    const child = spawn(this.config.command, [...(this.config.args ?? [])], {
      cwd: this.config.cwd ?? root,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: process.platform === 'win32',
    })
    this.child = child
    child.stderr.on('data', (chunk: Buffer) => process.stderr.write(chunk))
    child.on('exit', () => this.rejectAll(new Error(`lsp server "${this.config.name}" exited`)))
    child.stdout.on('data', (chunk: Buffer) => this.onData(chunk))
    await this.request('initialize', {
      processId: process.pid,
      rootUri: pathToFileURL(root).href,
      capabilities: {
        textDocument: {
          hover: { contentFormat: ['markdown', 'plaintext'] },
          definition: {},
          publishDiagnostics: {},
        },
      },
    })
    this.notify('initialized', {})
  }

  /**
   * 打开文件并发送 didOpen（只发一次）。
   * @param path - 文件绝对路径。
   * @param languageId - 语言标识。
   * @param text - 文件内容。
   */
  open(path: string, languageId: string, text: string): void {
    if (this.opened.has(path)) return
    this.opened.add(path)
    this.notify('textDocument/didOpen', {
      textDocument: { uri: pathToFileURL(path).href, languageId, version: 1, text },
    })
  }

  /**
   * 请求 hover。
   * @param path - 文件路径。
   * @param line - 0-based 行。
   * @param character - 0-based 列。
   * @returns hover 结果。
   */
  async hover(path: string, line: number, character: number): Promise<unknown> {
    return await this.request('textDocument/hover', {
      textDocument: { uri: pathToFileURL(path).href },
      position: { line, character },
    })
  }

  /**
   * 请求 definition。
   * @param path - 文件路径。
   * @param line - 0-based 行。
   * @param character - 0-based 列。
   * @returns 定义位置。
   */
  async definition(path: string, line: number, character: number): Promise<unknown> {
    return await this.request('textDocument/definition', {
      textDocument: { uri: pathToFileURL(path).href },
      position: { line, character },
    })
  }

  /**
   * 读取缓存的诊断，最多等一小段时间。
   * @param path - 文件路径。
   * @returns 诊断数组。
   */
  async readDiagnostics(path: string): Promise<readonly Diagnostic[]> {
    const uri = pathToFileURL(path).href
    const deadline = Date.now() + DIAGNOSTICS_WAIT_MS
    while (!this.diagnostics.has(uri) && Date.now() < deadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20))
    }
    return this.diagnostics.get(uri) ?? []
  }

  /** 关闭连接。 */
  close(): void {
    this.rejectAll(new Error(`lsp server "${this.config.name}" closed`))
    this.child?.kill()
    this.child = undefined
  }

  /**
   * 发送请求。
   * @param method - 方法。
   * @param params - 参数。
   * @returns result。
   */
  private request(method: string, params: unknown): Promise<unknown> {
    const child = this.child
    if (child === undefined) return Promise.reject(new Error(`lsp server "${this.config.name}" is not running`))
    const id = this.nextId++
    return new Promise<unknown>((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`lsp request "${method}" timed out`))
      }, REQUEST_TIMEOUT_MS)
      this.pending.set(id, { resolve: resolvePromise, reject, timer })
      this.send({ jsonrpc: '2.0', id, method, params })
    })
  }

  /**
   * 发送通知。
   * @param method - 方法。
   * @param params - 参数。
   */
  private notify(method: string, params: unknown): void {
    this.send({ jsonrpc: '2.0', method, params })
  }

  /**
   * 写入一个 Content-Length 帧。
   * @param message - JSON-RPC 消息。
   */
  private send(message: unknown): void {
    const body = JSON.stringify(message)
    this.child?.stdin.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`)
  }

  /**
   * 解析 stdout 的帧。
   * @param chunk - 新数据。
   */
  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n')
      if (headerEnd < 0) return
      const header = this.buffer.subarray(0, headerEnd).toString('ascii')
      const match = /Content-Length:\s*(\d+)/i.exec(header)
      if (match === null) {
        this.buffer = this.buffer.subarray(headerEnd + 4)
        continue
      }
      const length = Number(match[1])
      const bodyStart = headerEnd + 4
      if (this.buffer.length < bodyStart + length) return
      const body = this.buffer.subarray(bodyStart, bodyStart + length).toString('utf8')
      this.buffer = this.buffer.subarray(bodyStart + length)
      let message: Record<string, unknown>
      try {
        message = JSON.parse(body) as Record<string, unknown>
      } catch {
        continue
      }
      this.onMessage(message)
    }
  }

  /**
   * 处理一条消息。
   * @param message - JSON-RPC 消息。
   */
  private onMessage(message: Record<string, unknown>): void {
    const id = message.id
    if (typeof id === 'number') {
      const pending = this.pending.get(id)
      if (pending === undefined) return
      this.pending.delete(id)
      clearTimeout(pending.timer)
      if (message.error !== undefined) {
        const error = message.error as { message?: unknown }
        pending.reject(new Error(typeof error.message === 'string' ? error.message : 'lsp error'))
      } else {
        pending.resolve(message.result)
      }
      return
    }
    if (message.method === 'textDocument/publishDiagnostics') {
      const params = message.params as { uri?: unknown; diagnostics?: unknown }
      if (typeof params.uri === 'string' && Array.isArray(params.diagnostics)) {
        this.diagnostics.set(params.uri, params.diagnostics as Diagnostic[])
      }
    }
  }

  /**
   * 拒绝全部挂起请求。
   * @param error - 原因。
   */
  private rejectAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
      this.pending.delete(id)
    }
  }
}

/**
 * 把 LSP hover 结果格式化成文本。
 * @param value - hover result。
 * @returns 文本。
 */
function formatHover(value: unknown): string {
  if (value === null || value === undefined) return '(no hover)'
  const hover = value as { contents?: unknown }
  const contents = hover.contents
  if (typeof contents === 'string') return contents
  if (Array.isArray(contents)) {
    return contents.map((item) => typeof item === 'string' ? item : String((item as { value?: unknown }).value ?? '')).join('\n')
  }
  if (typeof contents === 'object' && contents !== null) {
    return String((contents as { value?: unknown }).value ?? '(no hover)')
  }
  return '(no hover)'
}

/**
 * 把 definition 结果格式化成文本。
 * @param value - definition result。
 * @returns 文本。
 */
function formatDefinition(value: unknown): string {
  if (value === null || value === undefined) return '(no definition)'
  const items = Array.isArray(value) ? value : [value]
  return items.map((item) => {
    const location = item as {
      uri?: unknown
      range?: { start?: { line?: number; character?: number } }
    }
    if (typeof location.uri !== 'string') return String(item)
    const line = (location.range?.start?.line ?? 0) + 1
    const character = (location.range?.start?.character ?? 0) + 1
    return `${location.uri}:${line}:${character}`
  }).join('\n')
}

/**
 * 按扩展名选择服务器。
 * @param servers - 已启动的连接。
 * @param path - 文件路径。
 * @returns 连接。
 */
function pick(servers: readonly ServerConnection[], path: string): ServerConnection {
  const extension = extname(path)
  const match = servers.find((server) => server.config.extensions?.includes(extension) === true)
  const chosen = match ?? servers[0]
  if (chosen === undefined) throw new Error('no lsp server is configured')
  return chosen
}

/** 读取全文的默认上限：4 MiB。 */
const DEFAULT_MAX_FILE_BYTES = 4 * 1024 * 1024

/**
 * 挂载 LSP 工具。
 * @param ctx - 拥有 tools 服务的 context。
 * @param options - home、工作目录、可选 fs provider 与单文件读取上限。
 * @returns 关闭服务器并移除工具的 disposer。
 */
export async function mountLspTools(
  ctx: Context,
  options: { home: string; cwd: string; fs?: FsService; maxFileBytes?: number },
): Promise<() => void> {
  const configs = await loadLspConfig(options.home)
  if (configs.length === 0) return () => {}
  const root = resolve(options.cwd)
  // 语言服务器协议要全文：只读 provider 的 read，不绕过根与大小上限。
  const provider: FsService | undefined = options.fs ?? ctx.fs
  if (provider === undefined) {
    throw new Error('mountLspTools requires a filesystem provider; mount @new-harness/fs-local or pass options.fs')
  }
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  /**
   * 通过 fs provider 读一个文本文件。
   * @param file - 绝对路径。
   * @returns 文件文本。
   */
  const readText = async (file: string): Promise<string> => {
    const bytes = await provider.read(file, maxFileBytes)
    return new TextDecoder().decode(bytes)
  }
  const servers: ServerConnection[] = []
  const disposers: Array<() => void> = []
  const fileOf = (path: string): string => {
    const target = resolve(root, path)
    if (target !== root && !target.startsWith(root + sep)) throw new Error(`path "${path}" escapes the working directory`)
    return target
  }
  const languageOf = (path: string): string => {
    const extension = extname(path).slice(1)
    return extension.length === 0 ? 'plaintext' : extension
  }
  try {
    for (const config of configs) {
      const client = new LspClient(config)
      await client.start(root)
      servers.push({ config, client })
    }
  } catch (error) {
    for (const server of servers) server.client.close()
    throw error
  }

  const position = (value: Record<string, unknown>): { line: number; character: number } => {
    if (typeof value.line !== 'number' || !Number.isInteger(value.line) || value.line < 1) {
      throw new Error('"line" must be a positive integer (1-based)')
    }
    if (typeof value.character !== 'number' || !Number.isInteger(value.character) || value.character < 1) {
      throw new Error('"character" must be a positive integer (1-based)')
    }
    return { line: value.line - 1, character: value.character - 1 }
  }

  const hoverTool: ToolDefinition = {
    name: 'lsp_hover',
    description: 'Show hover information at a 1-based line/character in a file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        line: { type: 'number' },
        character: { type: 'number' },
      },
      required: ['path', 'line', 'character'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const value = input as Record<string, unknown>
      if (typeof value.path !== 'string') throw new Error('"path" must be a string')
      const file = fileOf(value.path)
      const { line, character } = position(value)
      const server = pick(servers, file)
      server.client.open(file, languageOf(file), await readText(file))
      return { content: formatHover(await server.client.hover(file, line, character)) }
    },
  }

  const definitionTool: ToolDefinition = {
    name: 'lsp_definition',
    description: 'Find the definition at a 1-based line/character in a file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        line: { type: 'number' },
        character: { type: 'number' },
      },
      required: ['path', 'line', 'character'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const value = input as Record<string, unknown>
      if (typeof value.path !== 'string') throw new Error('"path" must be a string')
      const file = fileOf(value.path)
      const { line, character } = position(value)
      const server = pick(servers, file)
      server.client.open(file, languageOf(file), await readText(file))
      return { content: formatDefinition(await server.client.definition(file, line, character)) }
    },
  }

  const diagnosticsTool: ToolDefinition = {
    name: 'lsp_diagnostics',
    description: 'Read diagnostics reported for a file.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const value = input as Record<string, unknown>
      if (typeof value.path !== 'string') throw new Error('"path" must be a string')
      const file = fileOf(value.path)
      const server = pick(servers, file)
      server.client.open(file, languageOf(file), await readText(file))
      const diagnostics = await server.client.readDiagnostics(file)
      if (diagnostics.length === 0) return { content: 'no diagnostics' }
      const lines = diagnostics.map((diagnostic) => {
        const line = (diagnostic.range?.start?.line ?? 0) + 1
        const character = (diagnostic.range?.start?.character ?? 0) + 1
        return `${line}:${character} ${diagnostic.message ?? '(no message)'}`
      })
      return { content: lines.join('\n') }
    },
  }

  for (const tool of [hoverTool, definitionTool, diagnosticsTool]) disposers.push(ctx.tools.declare(tool))
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
    for (const server of servers) server.client.close()
  }
}
