/**
 * 最小 MCP stdio 客户端：启动一个服务器进程，完成 initialize 与 tools/list，
 * 提供 tools/call，并把服务器工具挂成 harness 工具。
 *
 * 传输是逐行 JSON-RPC 2.0；stderr 原样转发到宿主。支持 tools 与 resources：
 * 远程工具挂成 `<server>__<tool>`；资源用三个共享工具暴露——`list_mcp_resources`、
 * `list_mcp_resource_templates`、`read_mcp_resource`，每个都要求显式的 `server`
 * 参数，内容只在调用时读取。配置里没有服务器时不注册这三个工具、也不写系统
 * 提示词段。配置来自 `<home>/mcp.json`。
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

/** `resources/list` 的一页。 */
export interface McpResourcePage {
  /** 这一页的资源。 */
  readonly resources: readonly McpResource[]
  /** 下一页游标；原样作为下一次调用的 `cursor`。 */
  readonly nextCursor?: string
}

/** 一个资源 URI 模板。 */
export interface McpResourceTemplate {
  /** 带占位符的 URI 模板。 */
  readonly uriTemplate: string
  /** 显示名。 */
  readonly name: string
  /** 说明。 */
  readonly description?: string
  /** MIME 类型。 */
  readonly mimeType?: string
}

/** `resources/templates/list` 的一页。 */
export interface McpResourceTemplatePage {
  /** 这一页的模板。 */
  readonly templates: readonly McpResourceTemplate[]
  /** 下一页游标；原样作为下一次调用的 `cursor`。 */
  readonly nextCursor?: string
}

/** `resources/read` 返回的一条内容；文本原样，二进制保留 base64。 */
export interface McpResourceContent {
  /** 内容所属的 URI。 */
  readonly uri: string
  /** MIME 类型。 */
  readonly mimeType?: string
  /** 文本内容。 */
  readonly text?: string
  /** 二进制内容的原始 base64；工具结果里会换成长度说明，不内联。 */
  readonly blob?: string
}

/** 请求超时；默认 30 秒。 */
const REQUEST_TIMEOUT_MS = 30_000

/** 客户端版本号。 */
const CLIENT_INFO = { name: 'new-harness', version: '0.0.0' }

/** 配置名规则。 */
const NAME_PATTERN = /^[a-zA-Z0-9_-]+$/

/**
 * 聚合资源分页时的页数上限。
 *
 * 不传游标时三个共享工具会替调用方收集全部分页；服务器一直返回同一个游标时
 * 必须是显式错误，而不是让一次工具调用挂死。
 */
const MAX_RESOURCE_PAGES = 100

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
   * 列出服务器的一页资源。
   *
   * 不传 `cursor` 时按服务器默认分页返回第一页；把响应里的 `nextCursor` 原样
   * 传回来取下一页。服务器不支持 resources 时由调用方处理 rejection。
   * @param cursor - 上一页的 `nextCursor`。
   * @returns 一页资源与可选的下一页游标。
   */
  async listResources(cursor?: string): Promise<McpResourcePage> {
    const result = await this.request('resources/list', cursor === undefined ? {} : { cursor }) as {
      resources?: unknown
      nextCursor?: unknown
    }
    const resources = Array.isArray(result.resources) ? result.resources : []
    return Object.freeze({
      resources: Object.freeze(resources.map((resource, index) => {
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
      })),
      ...(typeof result.nextCursor === 'string' && result.nextCursor !== ''
        ? { nextCursor: result.nextCursor }
        : {}),
    })
  }

  /**
   * 列出服务器的一页资源模板。
   * @param cursor - 上一页的 `nextCursor`。
   * @returns 一页模板与可选的下一页游标。
   */
  async listResourceTemplates(cursor?: string): Promise<McpResourceTemplatePage> {
    const result = await this.request('resources/templates/list', cursor === undefined ? {} : { cursor }) as {
      resourceTemplates?: unknown
      nextCursor?: unknown
    }
    const templates = Array.isArray(result.resourceTemplates) ? result.resourceTemplates : []
    return Object.freeze({
      templates: Object.freeze(templates.map((template, index) => {
        if (typeof template !== 'object' || template === null) {
          throw new Error(`mcp server "${this.config.name}" resource template ${index} is invalid`)
        }
        const value = template as Record<string, unknown>
        if (typeof value.uriTemplate !== 'string' || typeof value.name !== 'string') {
          throw new Error(`mcp server "${this.config.name}" resource template ${index} needs uriTemplate and name`)
        }
        return {
          uriTemplate: value.uriTemplate,
          name: value.name,
          ...(typeof value.description === 'string' ? { description: value.description } : {}),
          ...(typeof value.mimeType === 'string' ? { mimeType: value.mimeType } : {}),
        }
      })),
      ...(typeof result.nextCursor === 'string' && result.nextCursor !== ''
        ? { nextCursor: result.nextCursor }
        : {}),
    })
  }

  /**
   * 读取一个资源。
   *
   * 返回结构化内容：`text` 原样保留，`blob` 也保留原始 base64（程序化调用方
   * 需要它）；模型可见文本由工具层的渲染函数换成长度说明。
   * @param uri - 资源 URI。
   * @returns 内容条目；服务器没给内容时报错。
   */
  async readResource(uri: string): Promise<readonly McpResourceContent[]> {
    const result = await this.request('resources/read', { uri }) as { contents?: unknown }
    const contents = Array.isArray(result.contents) ? result.contents : []
    if (contents.length === 0) {
      throw new Error(`mcp server "${this.config.name}" returned no contents for resource "${uri}"`)
    }
    return Object.freeze(contents.map((item, index) => {
      if (typeof item !== 'object' || item === null) {
        throw new Error(`mcp server "${this.config.name}" resource content ${index} is invalid`)
      }
      const value = item as Record<string, unknown>
      const itemUri = typeof value.uri === 'string' && value.uri !== '' ? value.uri : uri
      const mimeType = typeof value.mimeType === 'string' ? value.mimeType : undefined
      const text = typeof value.text === 'string' ? value.text : undefined
      const blob = typeof value.blob === 'string' ? value.blob : undefined
      if (text === undefined && blob === undefined) {
        throw new Error(`mcp server "${this.config.name}" resource content ${index} has neither text nor blob`)
      }
      return {
        uri: itemUri,
        ...(mimeType === undefined ? {} : { mimeType }),
        ...(text === undefined ? {} : { text }),
        ...(blob === undefined ? {} : { blob }),
      }
    }))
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
 * 启动全部配置的 MCP 服务器，把工具与共享资源工具挂到 harness。
 *
 * 每个服务器的工具仍按 `<server>__<tool>` 命名；资源不再按服务器各挂两个工具，
 * 而是由三个共享工具按 `server` 参数显式选择（一次实现，一处参数 schema）。
 * 单个服务器启动失败不阻断 harness：错误写 stderr，共享资源工具对该服务器的
 * 调用会报同一条原因。配置里没有服务器时既没有资源工具，也没有提示词段。
 * @param ctx - 拥有 tools 服务（可选 context 服务）的 context。
 * @param home - harness home，读取 `mcp.json`。
 * @returns 关闭函数。
 */
export async function mountMcpTools(ctx: Context, home: string): Promise<() => void> {
  const configs = await loadMcpConfig(home)
  const servers: McpServerEntry[] = []
  const disposers: Array<() => void> = []
  try {
    for (const config of configs) {
      const client = new McpClient(config)
      const entry: McpServerEntry = { config, client }
      servers.push(entry)
      let tools: readonly McpTool[]
      try {
        tools = await client.start()
      } catch (error) {
        const reason = error instanceof Error ? error : new Error(String(error))
        entry.error = reason
        process.stderr.write(`mcp: server "${config.name}" failed to start: ${reason.message}\n`)
        client.close()
        continue
      }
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
    }
    if (servers.length > 0) {
      disposers.push(...mountResourceTools(ctx, servers))
      const prompt = registerResourcePrompt(ctx, servers)
      if (prompt !== undefined) disposers.push(prompt)
    }
  } catch (error) {
    for (const client of servers.map((entry) => entry.client)) client.close()
    for (const dispose of disposers) dispose()
    throw error
  }
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
    for (const client of servers.map((entry) => entry.client)) client.close()
  }
}

/** 已配置服务器的运行时条目。 */
interface McpServerEntry {
  /** 服务器配置。 */
  readonly config: McpServerConfig
  /** 已创建的客户端；启动失败时已关闭。 */
  readonly client: McpClient
  /** 启动失败原因；成功时为 undefined。 */
  error?: Error
}

/** `ctx.context` 里本包用到的最小形状：注册一个 system prompt section。 */
interface SectionRegistry {
  /**
   * 注册 section。
   * @param section - 名称、排序与文本。
   * @returns 撤销注册的 disposer。
   */
  registerSection(section: { name: string; order?: number; text: string }): () => void
}

/**
 * 从工具输入里取一个非空字符串参数。
 * @param input - 工具入参。
 * @param key - 参数名。
 * @returns 参数值；缺失或不是非空字符串时为 undefined。
 */
function stringArg(input: unknown, key: string): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const value = (input as Record<string, unknown>)[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * 按名字找共享工具要操作的服务器。
 *
 * 未知名字与启动失败的服务器都显式报错，不退回默认服务器、也不返回空结果。
 * @param input - 工具入参。
 * @param servers - 已配置的服务器。
 * @returns 可用的服务器条目。
 */
function serverOf(input: unknown, servers: readonly McpServerEntry[]): McpServerEntry {
  const name = stringArg(input, 'server')
  if (name === undefined) throw new Error('"server" must be a non-empty string')
  const entry = servers.find((candidate) => candidate.config.name === name)
  if (entry === undefined) {
    const names = servers.map((candidate) => candidate.config.name).join(', ')
    throw new Error(`unknown MCP server "${name}"${names === '' ? '' : `; configured: ${names}`}`)
  }
  if (entry.error !== undefined) {
    throw new Error(`MCP server "${name}" is not available: ${entry.error.message}`)
  }
  return entry
}

/**
 * 收集一个服务器的全部分页资源。
 *
 * 只在调用方没给 `cursor` 时使用；遇到一直返回游标的服务器在上限处报错。
 * @param client - 已启动的客户端。
 * @returns 合并后的资源列表。
 */
async function allResources(client: McpClient): Promise<{ resources: readonly McpResource[] }> {
  const resources: McpResource[] = []
  let cursor: string | undefined
  for (let page = 0; ; page += 1) {
    if (page >= MAX_RESOURCE_PAGES) {
      throw new Error(`MCP server "${client.config.name}" resource pagination did not finish after ${MAX_RESOURCE_PAGES} pages`)
    }
    const listed = await client.listResources(cursor)
    resources.push(...listed.resources)
    cursor = listed.nextCursor
    if (cursor === undefined) return { resources }
  }
}

/**
 * 收集一个服务器的全部分页资源模板。
 * @param client - 已启动的客户端。
 * @returns 合并后的模板列表。
 */
async function allResourceTemplates(client: McpClient): Promise<{ resourceTemplates: readonly McpResourceTemplate[] }> {
  const templates: McpResourceTemplate[] = []
  let cursor: string | undefined
  for (let page = 0; ; page += 1) {
    if (page >= MAX_RESOURCE_PAGES) {
      throw new Error(`MCP server "${client.config.name}" resource template pagination did not finish after ${MAX_RESOURCE_PAGES} pages`)
    }
    const listed = await client.listResourceTemplates(cursor)
    templates.push(...listed.templates)
    cursor = listed.nextCursor
    if (cursor === undefined) return { resourceTemplates: templates }
  }
}

/**
 * 把任意 JSON 值里的 `blob` 字段换成长度说明。
 * @param value - 待渲染的结果。
 * @returns 不含 base64 载荷的副本。
 */
function withoutBlobs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => withoutBlobs(entry))
  if (value === null || typeof value !== 'object') return value
  const result: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    result[key] = key === 'blob' && typeof entry === 'string'
      ? `[binary resource: ${entry.length} base64 characters, not inlined]`
      : withoutBlobs(entry)
  }
  return result
}

/**
 * 渲染一次资源操作的工具结果。
 *
 * 第一行标明服务器归属，后面是 JSON；二进制只留长度说明，文本、URI 与 MIME
 * 原样保留。
 * @param server - 服务器名。
 * @param result - 服务器返回的结构化结果。
 * @returns 模型可见文本。
 */
function renderResourceResult(server: string, result: unknown): string {
  return `MCP server: ${server}\n${JSON.stringify(withoutBlobs(result), null, 2)}`
}

/**
 * 三个共享资源工具的参数 schema：都要求显式 `server` 名。
 * @param extra - 额外的可选字段。
 * @param required - 除 `server` 外必须给出的字段。
 * @returns JSON Schema。
 */
function resourceSchema(
  extra: Record<string, unknown>,
  required: readonly string[],
): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      server: { type: 'string', description: 'Configured MCP server name.' },
      ...extra,
    },
    required: ['server', ...required],
    additionalProperties: false,
  }
}

/**
 * 注册三个共享资源工具。
 *
 * 工具注册与服务器连接结果无关：连接失败只让调用报错，不改变工具面（避免一次
 * 瞬时的连接失败把工具从模型可见面上抹掉）。
 * @param ctx - 拥有 tools 服务的 context。
 * @param servers - 已配置的服务器。
 * @returns 撤销这次注册的 disposer 列表。
 */
function mountResourceTools(ctx: Context, servers: readonly McpServerEntry[]): Array<() => void> {
  const listResources: ToolDefinition = {
    name: 'list_mcp_resources',
    description: 'List the resources one MCP server exposes. Omit cursor to read every page; pass a previous nextCursor to read one page.',
    parameters: resourceSchema(
      { cursor: { type: 'string', description: 'Opaque cursor returned by a previous page.' } },
      [],
    ),
    execute: async (input): Promise<ToolResult> => {
      const entry = serverOf(input, servers)
      const cursor = stringArg(input, 'cursor')
      const result = cursor === undefined
        ? await allResources(entry.client)
        : await entry.client.listResources(cursor)
      return { content: renderResourceResult(entry.config.name, result) }
    },
  }
  const listTemplates: ToolDefinition = {
    name: 'list_mcp_resource_templates',
    description: 'List the resource URI templates one MCP server exposes. Omit cursor to read every page; pass a previous nextCursor to read one page.',
    parameters: resourceSchema(
      { cursor: { type: 'string', description: 'Opaque cursor returned by a previous page.' } },
      [],
    ),
    execute: async (input): Promise<ToolResult> => {
      const entry = serverOf(input, servers)
      const cursor = stringArg(input, 'cursor')
      const result = cursor === undefined
        ? await allResourceTemplates(entry.client)
        : await entry.client.listResourceTemplates(cursor)
      return { content: renderResourceResult(entry.config.name, result) }
    },
  }
  const readResource: ToolDefinition = {
    name: 'read_mcp_resource',
    description: 'Read one MCP resource by URI from one server. Resources are fetched on demand; binary contents are reported by size, not inlined.',
    parameters: resourceSchema(
      { uri: { type: 'string', description: 'Resource URI, as listed or expanded from a template.' } },
      ['uri'],
    ),
    execute: async (input): Promise<ToolResult> => {
      const entry = serverOf(input, servers)
      const uri = stringArg(input, 'uri')
      if (uri === undefined) throw new Error('"uri" must be a non-empty string')
      return { content: renderResourceResult(entry.config.name, { contents: await entry.client.readResource(uri) }) }
    },
  }
  return [
    ctx.tools.declare(listResources),
    ctx.tools.declare(listTemplates),
    ctx.tools.declare(readResource),
  ]
}

/**
 * 把可见服务器名单写进系统提示词段。
 *
 * 没有服务器、或宿主没挂 context 服务时不注册任何段落。
 * @param ctx - harness context。
 * @param servers - 已配置的服务器。
 * @returns 撤销注册的 disposer；没有注册时为 undefined。
 */
function registerResourcePrompt(ctx: Context, servers: readonly McpServerEntry[]): (() => void) | undefined {
  const context = ctx.get('context') as SectionRegistry | undefined
  if (context === undefined) return undefined
  const names = JSON.stringify(servers.map((entry) => entry.config.name))
  return context.registerSection({
    name: 'mcp-resources',
    order: 20,
    text: `MCP resource servers: ${names}. Use list_mcp_resources, list_mcp_resource_templates, or read_mcp_resource with one of these names as the "server" argument; resources are read on demand.`,
  })
}
