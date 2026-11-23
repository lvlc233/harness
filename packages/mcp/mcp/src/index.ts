/**
 * 最小 MCP stdio 客户端：启动一个服务器进程，完成 initialize 与 tools/list，
 * 提供 tools/call，并把服务器工具挂成 harness 工具。
 *
 * 传输是逐行 JSON-RPC 2.0；stderr 原样转发到宿主。只支持 tools，不支持
 * resources/prompts/sampling。配置来自 `<home>/mcp.json`。
 *
 * @module @new-harness/mcp
 */

import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Context } from 'cordis'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** 一个 MCP 服务器配置。 */
export interface McpServerConfig {
  /** 工具名前缀；只允许字母、数字、下划线、短横线。 */
  readonly name: string
  /** 启动命令。 */
  readonly command: string
  /** 命令参数。 */
  readonly args?: readonly string[]
  /** 额外环境变量。 */
  readonly env?: Readonly<Record<string, string>>
  /** 工作目录。 */
  readonly cwd?: string
}

/** 一个远程工具。 */
export interface McpTool {
  /** 原始工具名。 */
  readonly name: string
  /** 说明。 */
  readonly description: string
  /** JSON Schema 参数。 */
  readonly inputSchema: Record<string, unknown>
}

/** 一次工具调用的结果。 */
export interface McpCallResult {
  /** 文本结果。 */
  readonly content: string
  /** 服务器是否标记失败。 */
  readonly isError: boolean
}

/** 一个远程资源。 */
export interface McpResource {
  /** 资源 URI。 */
  readonly uri: string
  /** 显示名。 */
  readonly name: string
  /** 说明。 */
  readonly description?: string
  /** MIME 类型。 */
  readonly mimeType?: string
}

/** 请求超时；默认 30 秒。 */
const REQUEST_TIMEOUT_MS = 30_000

/** 客户端版本号。 */
const CLIENT_INFO = { name: 'new-harness', version: '0.0.0' }

/** 配置名规则。 */
const NAME_PATTERN = /^[a-zA-Z0-9_-]+$/

/** 一个挂起的请求。 */
interface Pending {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: NodeJS.Timeout
}

/**
 * 校验服务器配置。
 * @param raw - 原始值。
 * @returns 规范化配置。
 */
function parseServer(raw: unknown, index: number): McpServerConfig {
  if (typeof raw !== 'object' || raw === null) throw new Error(`mcp server ${index} must be an object`)
  const value = raw as Record<string, unknown>
  if (typeof value.name !== 'string' || !NAME_PATTERN.test(value.name)) {
    throw new Error(`mcp server ${index} has an invalid name`)
  }
  if (typeof value.command !== 'string' || value.command.length === 0) {
    throw new Error(`mcp server "${value.name}" needs a command`)
  }
  if (value.args !== undefined && (!Array.isArray(value.args) || value.args.some((item) => typeof item !== 'string'))) {
    throw new Error(`mcp server "${value.name}" args must be strings`)
  }
  if (value.env !== undefined && (typeof value.env !== 'object' || value.env === null)) {
    throw new Error(`mcp server "${value.name}" env must be an object`)
  }
  return {
    name: value.name,
    command: value.command,
    ...(value.args === undefined ? {} : { args: value.args as string[] }),
    ...(value.env === undefined ? {} : { env: value.env as Record<string, string> }),
    ...(value.cwd === undefined ? {} : { cwd: String(value.cwd) }),
  }
}

/**
 * 读取 `<home>/mcp.json`。
 * @param home - harness home。
 * @returns 服务器配置；没有文件时为空数组。
 */
export async function loadMcpConfig(home: string): Promise<readonly McpServerConfig[]> {
  const path = join(home, 'mcp.json')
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
    throw new Error(`mcp config "${path}" is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  const servers = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { servers?: unknown }).servers)
      ? (parsed as { servers: unknown[] }).servers
      : undefined
  if (servers === undefined) throw new Error(`mcp config "${path}" must be an array or { "servers": [] }`)
  const configs = servers.map((server, index) => parseServer(server, index))
  const names = new Set<string>()
  for (const config of configs) {
    if (names.has(config.name)) throw new Error(`duplicate mcp server name "${config.name}"`)
    names.add(config.name)
  }
  return Object.freeze(configs)
}

/** 一个运行中的 MCP 服务器连接。 */
export class McpClient {
  /** 配置。 */
  readonly config: McpServerConfig

  private child: ChildProcessWithoutNullStreams | undefined
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private closing = false

  /**
   * @param config - 服务器配置。
   */
  constructor(config: McpServerConfig) {
    this.config = config
  }

  /**
   * 启动服务器并完成初始化、列出工具。
   * @returns 远程工具。
   */
  async start(): Promise<readonly McpTool[]> {
    const child = spawn(this.config.command, [...(this.config.args ?? [])], {
      cwd: this.config.cwd,
      env: { ...process.env, ...this.config.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: process.platform === 'win32',
    })
    this.child = child
    child.stderr.on('data', (chunk: Buffer) => process.stderr.write(chunk))
    child.on('exit', () => {
      this.rejectAll(new Error(`mcp server "${this.config.name}" exited`))
    })
    child.on('error', (error) => {
      this.rejectAll(error)
    })
    const lines = createInterface({ input: child.stdout })
    lines.on('line', (line) => this.onLine(line))

    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: CLIENT_INFO,
    })
    this.notify('notifications/initialized', {})
    const listed = await this.request('tools/list', {}) as { tools?: unknown }
    const tools = Array.isArray(listed.tools) ? listed.tools : []
    return Object.freeze(tools.map((tool, index) => {
      if (typeof tool !== 'object' || tool === null) throw new Error(`mcp server "${this.config.name}" tool ${index} is invalid`)
      const value = tool as Record<string, unknown>
      if (typeof value.name !== 'string' || value.name.length === 0) {
        throw new Error(`mcp server "${this.config.name}" tool ${index} has no name`)
      }
      return {
        name: value.name,
        description: typeof value.description === 'string' ? value.description : '',
        inputSchema: typeof value.inputSchema === 'object' && value.inputSchema !== null
          ? value.inputSchema as Record<string, unknown>
          : { type: 'object', properties: {} },
      }
    }))
  }

  /**
   * 调用一个远程工具。
   * @param name - 原始工具名。
   * @param args - 参数。
   * @returns 文本结果与错误标记。
   */
  async callTool(name: string, args: unknown): Promise<McpCallResult> {
    const result = await this.request('tools/call', { name, arguments: args }) as {
      content?: unknown
      isError?: unknown
    }
    const parts: string[] = []
    if (Array.isArray(result.content)) {
      for (const item of result.content) {
        if (typeof item !== 'object' || item === null) continue
        const value = item as Record<string, unknown>
        if (value.type === 'text' && typeof value.text === 'string') parts.push(value.text)
        else if (typeof value.type === 'string') parts.push(`[${value.type}]`)
      }
    }
    return {
      content: parts.length === 0 ? '(no content)' : parts.join('\n'),
      isError: result.isError === true,
    }
  }

  /**
   * 列出服务器资源；不支持时由调用方处理 rejection。
   * @returns 资源数组。
   */
  async listResources(): Promise<readonly McpResource[]> {
    const result = await this.request('resources/list', {}) as { resources?: unknown }
    const resources = Array.isArray(result.resources) ? result.resources : []
    return Object.freeze(resources.map((resource, index) => {
      if (typeof resource !== 'object' || resource === null) {
        throw new Error(`mcp server "${this.config.name}" resource ${index} is invalid`)
      }
      const value = resource as Record<string, unknown>
      if (typeof value.uri !== 'string' || typeof value.name !== 'string') {
        throw new Error(`mcp server "${this.config.name}" resource ${index} needs uri and name`)
      }
      return {
        uri: value.uri,
        name: value.name,
        ...(typeof value.description === 'string' ? { description: value.description } : {}),
        ...(typeof value.mimeType === 'string' ? { mimeType: value.mimeType } : {}),
      }
    }))
  }

  /**
   * 读取一个资源。
   * @param uri - 资源 URI。
   * @returns 文本内容。
   */
  async readResource(uri: string): Promise<string> {
    const result = await this.request('resources/read', { uri }) as { contents?: unknown }
    const parts: string[] = []
    if (Array.isArray(result.contents)) {
      for (const item of result.contents) {
        if (typeof item !== 'object' || item === null) continue
        const value = item as Record<string, unknown>
        if (typeof value.text === 'string') parts.push(value.text)
        else if (typeof value.blob === 'string') parts.push(`[blob ${String(value.mimeType ?? 'application/octet-stream')}]`)
      }
    }
    return parts.length === 0 ? '(empty resource)' : parts.join('\n')
  }

  /** 关闭服务器进程。 */
  close(): void {
    if (this.closing) return
    this.closing = true
    this.rejectAll(new Error(`mcp server "${this.config.name}" closed`))
    this.child?.kill()
    this.child = undefined
  }

  /**
   * 发送请求并等待响应。
   * @param method - 方法名。
   * @param params - 参数。
   * @returns result。
   */
  private request(method: string, params: unknown): Promise<unknown> {
    const child = this.child
    if (child === undefined) return Promise.reject(new Error(`mcp server "${this.config.name}" is not running`))
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`mcp request "${method}" timed out`))
      }, REQUEST_TIMEOUT_MS)
      this.pending.set(id, { resolve, reject, timer })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  /**
   * 发送通知。
   * @param method - 方法名。
   * @param params - 参数。
   */
  private notify(method: string, params: unknown): void {
    this.child?.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  }

  /**
   * 处理一行响应。
   * @param line - 一行 JSON。
   */
  private onLine(line: string): void {
    if (line.trim().length === 0) return
    let message: Record<string, unknown>
    try {
      message = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    const id = message.id
    if (typeof id !== 'number') return
    const pending = this.pending.get(id)
    if (pending === undefined) return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    if (message.error !== undefined) {
      const error = message.error as { message?: unknown }
      pending.reject(new Error(typeof error.message === 'string' ? error.message : 'mcp error'))
      return
    }
    pending.resolve(message.result)
  }

  /**
   * 拒绝所有挂起请求。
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
 * 启动全部配置的 MCP 服务器，把工具挂到 harness。
 * @param ctx - 拥有 tools 服务的 context。
 * @param home - harness home，读取 `mcp.json`。
 * @returns 关闭函数。
 */
export async function mountMcpTools(ctx: Context, home: string): Promise<() => void> {
  const configs = await loadMcpConfig(home)
  const clients: McpClient[] = []
  const disposers: Array<() => void> = []
  try {
    for (const config of configs) {
      const client = new McpClient(config)
      clients.push(client)
      const tools = await client.start()
      for (const tool of tools) {
        const definition: ToolDefinition = {
          name: `${config.name}__${tool.name}`,
          description: tool.description || `MCP tool ${tool.name} from ${config.name}`,
          parameters: tool.inputSchema,
          execute: async (input): Promise<ToolResult> => {
            const result = await client.callTool(tool.name, input)
            return result.isError ? { content: result.content, isError: true } : { content: result.content }
          },
        }
        disposers.push(ctx.tools.declare(definition))
      }
      let resources: readonly McpResource[] = []
      try {
        resources = await client.listResources()
      } catch {
        // 服务器不支持 resources 时不影响 tools。
      }
      if (resources.length > 0) {
        const listTool: ToolDefinition = {
          name: `${config.name}__list_resources`,
          description: `List resources from MCP server ${config.name}.`,
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          execute: (): ToolResult => ({
            content: JSON.stringify(resources, null, 2),
          }),
        }
        const readTool: ToolDefinition = {
          name: `${config.name}__read_resource`,
          description: `Read one resource from MCP server ${config.name}.`,
          parameters: {
            type: 'object',
            properties: { uri: { type: 'string', description: 'Resource URI.' } },
            required: ['uri'],
            additionalProperties: false,
          },
          execute: async (input): Promise<ToolResult> => {
            if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
            const uri = (input as Record<string, unknown>).uri
            if (typeof uri !== 'string' || uri.length === 0) throw new Error('"uri" must be a non-empty string')
            return { content: await client.readResource(uri) }
          },
        }
        disposers.push(ctx.tools.declare(listTool))
        disposers.push(ctx.tools.declare(readTool))
      }
    }
  } catch (error) {
    for (const client of clients) client.close()
    for (const dispose of disposers) dispose()
    throw error
  }
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
    for (const client of clients) client.close()
  }
}
