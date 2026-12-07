/**
 * 最小 LSP 客户端：按 `<home>/lsp.json` 启动语言服务器，把日常编码需要的请求暴露成
 * 工具：hover、definition、diagnostics、completion、references、rename、
 * documentSymbol、workspaceSymbol。
 *
 * 只实现 Content-Length 分帧、initialize/didOpen 与这些请求；没有代码操作、签名帮助
 * 或格式化。`initialize` 返回的 `capabilities` 会记下来：新增的五类请求在服务器没有
 * 声明对应能力时直接报不可用，不发请求（workspaceSymbol 尤其不该盲发）。文件内容经
 * `ctx.fs` 读取：路径限制、大小上限与 provider 的根语义都走同一套，不再直接 `node:fs`。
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
 * 判断值是否为非数组的普通对象。
 * @param value - 待判断的值。
 * @returns 是对象时为 true。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 把一段可能多行的文本压成单行并截断。
 * @param text - 原始文本。
 * @param max - 最大字符数。
 * @returns 单行文本。
 */
function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/** LSP SymbolKind 数字对应的可读名；未知取值回落到 `kind-<n>`。 */
const SYMBOL_KIND_NAMES: Readonly<Record<number, string>> = Object.freeze({
  1: 'file',
  2: 'module',
  3: 'namespace',
  4: 'package',
  5: 'class',
  6: 'method',
  7: 'property',
  8: 'field',
  9: 'constructor',
  10: 'enum',
  11: 'interface',
  12: 'function',
  13: 'variable',
  14: 'constant',
  15: 'string',
  16: 'number',
  17: 'boolean',
  18: 'array',
  19: 'object',
  20: 'key',
  21: 'null',
  22: 'enumMember',
  23: 'struct',
  24: 'event',
  25: 'operator',
  26: 'typeParameter',
})

/** LSP CompletionItemKind 数字对应的可读名；未知取值回落到 `kind-<n>`。 */
const COMPLETION_KIND_NAMES: Readonly<Record<number, string>> = Object.freeze({
  1: 'text',
  2: 'method',
  3: 'function',
  4: 'constructor',
  5: 'field',
  6: 'variable',
  7: 'class',
  8: 'interface',
  9: 'module',
  10: 'property',
  11: 'unit',
  12: 'value',
  13: 'enum',
  14: 'keyword',
  15: 'snippet',
  16: 'color',
  17: 'file',
  18: 'reference',
  19: 'folder',
  20: 'enumMember',
  21: 'constant',
  22: 'struct',
  23: 'event',
  24: 'operator',
  25: 'typeParameter',
})

/**
 * 把 kind 数字翻译成可读名；缺失或未知都给出确定文本。
 * @param names - 该结果类别使用的 kind 表。
 * @param value - 服务器给的 kind。
 * @returns 可读名；缺失时为 `unknown`。
 */
function kindName(names: Readonly<Record<number, string>>, value: unknown): string {
  if (typeof value !== 'number') return 'unknown'
  return names[value] ?? `kind-${value}`
}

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
  private readonly opened = new Map<string, { version: number; text: string }>()
  /** `initialize` 返回的服务器能力；键是 LSP 的 capability 名。 */
  private capabilities: Readonly<Record<string, unknown>> = Object.freeze({})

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
    const result = await this.request('initialize', {
      processId: process.pid,
      rootUri: pathToFileURL(root).href,
      capabilities: {
        textDocument: {
          hover: { contentFormat: ['markdown', 'plaintext'] },
          definition: {},
          publishDiagnostics: {},
          completion: {
            contextSupport: true,
            completionItem: { snippetSupport: false, documentationFormat: ['markdown', 'plaintext'] },
          },
          references: {},
          rename: { prepareSupport: false },
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
        },
        workspace: { symbol: {} },
      },
    })
    this.capabilities = isRecord(result) && isRecord(result.capabilities)
      ? Object.freeze({ ...result.capabilities })
      : Object.freeze({})
    this.notify('initialized', {})
  }

  /**
   * 服务器是否声明了某项能力；`true` 与非空对象都算声明。
   * @param capability - LSP 能力键，例如 `referencesProvider`。
   * @returns 声明了时为 true。
   */
  supports(capability: string): boolean {
    const value = this.capabilities[capability]
    return value === true || (typeof value === 'object' && value !== null)
  }

  /**
   * 服务器声明的补全触发字符。
   * @returns 触发字符数组；没声明时为空。
   */
  completionTriggerCharacters(): readonly string[] {
    const provider = this.capabilities.completionProvider
    if (!isRecord(provider) || !Array.isArray(provider.triggerCharacters)) return []
    return provider.triggerCharacters.filter((item): item is string => typeof item === 'string')
  }

  /**
   * 打开或更新文件：首次发 didOpen，内容变化后发全量 didChange。
   * @param path - 文件绝对路径。
   * @param languageId - 语言标识。
   * @param text - 文件内容。
   */
  open(path: string, languageId: string, text: string): void {
    const previous = this.opened.get(path)
    if (previous === undefined) {
      this.opened.set(path, { version: 1, text })
      this.notify('textDocument/didOpen', {
        textDocument: { uri: pathToFileURL(path).href, languageId, version: 1, text },
      })
      return
    }
    if (previous.text === text) return
    // 旧诊断属于旧文本，不能让它冒充新文本的诊断。
    this.diagnostics.delete(pathToFileURL(path).href)
    const version = previous.version + 1
    this.opened.set(path, { version, text })
    this.notify('textDocument/didChange', {
      textDocument: { uri: pathToFileURL(path).href, version },
      contentChanges: [{ text }],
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
   * 请求补全。
   * @param path - 文件路径。
   * @param line - 0-based 行。
   * @param character - 0-based 列。
   * @param triggerCharacter - 触发的字符；省略时按手动触发（triggerKind 1）发。
   * @returns completion list 或 item 数组。
   */
  async completion(
    path: string,
    line: number,
    character: number,
    triggerCharacter?: string,
  ): Promise<unknown> {
    return await this.request('textDocument/completion', {
      textDocument: { uri: pathToFileURL(path).href },
      position: { line, character },
      context: triggerCharacter === undefined
        ? { triggerKind: 1 }
        : { triggerKind: 2, triggerCharacter },
    })
  }

  /**
   * 请求引用。
   * @param path - 文件路径。
   * @param line - 0-based 行。
   * @param character - 0-based 列。
   * @param includeDeclaration - 是否把声明本身算进引用。
   * @returns location 数组。
   */
  async references(
    path: string,
    line: number,
    character: number,
    includeDeclaration: boolean,
  ): Promise<unknown> {
    return await this.request('textDocument/references', {
      textDocument: { uri: pathToFileURL(path).href },
      position: { line, character },
      context: { includeDeclaration },
    })
  }

  /**
   * 请求重命名；只发请求，不改文件。
   * @param path - 文件路径。
   * @param line - 0-based 行。
   * @param character - 0-based 列。
   * @param newName - 新名字。
   * @returns WorkspaceEdit。
   */
  async rename(path: string, line: number, character: number, newName: string): Promise<unknown> {
    return await this.request('textDocument/rename', {
      textDocument: { uri: pathToFileURL(path).href },
      position: { line, character },
      newName,
    })
  }

  /**
   * 请求文档符号。
   * @param path - 文件路径。
   * @returns DocumentSymbol[] 或 SymbolInformation[]。
   */
  async documentSymbols(path: string): Promise<unknown> {
    return await this.request('textDocument/documentSymbol', {
      textDocument: { uri: pathToFileURL(path).href },
    })
  }

  /**
   * 请求工作区符号。
   * @param query - 查询文本；空串表示列出全部（由服务器决定）。
   * @returns SymbolInformation[] 或 WorkspaceSymbol[]。
   */
  async workspaceSymbols(query: string): Promise<unknown> {
    return await this.request('workspace/symbol', { query })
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
    const diagnostics = this.diagnostics.get(uri)
    if (diagnostics === undefined) {
      // 服务器没有在等待窗口内发布诊断：这是“还没算完/没收到”，不是“没有诊断”。
      throw new Error(`lsp server "${this.config.name}" did not publish diagnostics for ${path} within ${DIAGNOSTICS_WAIT_MS}ms`)
    }
    return diagnostics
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
 * @param value - definition 结果。
 * @returns 文本。
 */
function formatDefinition(value: unknown): string {
  return formatLocations(value, '(no definition)')
}

/**
 * 取一段 0-based range 的起点，换算成 1-based 行/列。
 * @param range - LSP range。
 * @returns 行、列；range 不合法时按 0 处理（显示为 `1:1`），不抛错。
 */
function rangeStart(range: unknown): { readonly line: number; readonly character: number } {
  const start = isRecord(range) && isRecord(range.start) ? range.start : {}
  const line = typeof start.line === 'number' && Number.isFinite(start.line) ? start.line : 0
  const character = typeof start.character === 'number' && Number.isFinite(start.character) ? start.character : 0
  return { line: line + 1, character: character + 1 }
}

/**
 * 取一段 0-based range 的终点，换算成 1-based 行/列。
 * @param range - LSP range。
 * @returns 行、列；range 不合法时按 0 处理（显示为 `1:1`），不抛错。
 */
function rangeEnd(range: unknown): { readonly line: number; readonly character: number } {
  const end = isRecord(range) && isRecord(range.end) ? range.end : {}
  const line = typeof end.line === 'number' && Number.isFinite(end.line) ? end.line : 0
  const character = typeof end.character === 'number' && Number.isFinite(end.character) ? end.character : 0
  return { line: line + 1, character: character + 1 }
}

/**
 * 把 CompletionItem 的 documentation 压成单行文本。
 * @param value - string 或 MarkupContent。
 * @returns 单行文档；没有时省略。
 */
function documentationText(value: unknown): string | undefined {
  if (typeof value === 'string') return value === '' ? undefined : oneLine(value, 80)
  if (isRecord(value) && typeof value.value === 'string' && value.value !== '') return oneLine(value.value, 80)
  return undefined
}

/**
 * 把补全结果格式化成文本。
 *
 * 支持 `CompletionList`（带 `isIncomplete`）与裸 `CompletionItem[]`；`isIncomplete` 为
 * true 时追加一行说明服务器可能还有更多结果，不把部分结果伪装成完整列表。
 * @param value - completion result。
 * @returns 每项一行。
 */
function formatCompletion(value: unknown): string {
  const list = isRecord(value) && Array.isArray(value.items) ? value : undefined
  const items = list !== undefined ? list.items as readonly unknown[] : Array.isArray(value) ? value : []
  if (items.length === 0) return '(no completions)'
  const lines = items.map((item) => {
    const record = isRecord(item) ? item : {}
    const label = typeof record.label === 'string' && record.label !== '' ? record.label : '(no label)'
    const segments = [`${label} [${kindName(COMPLETION_KIND_NAMES, record.kind)}]`]
    if (typeof record.detail === 'string' && record.detail !== '') segments.push(oneLine(record.detail, 120))
    const documentation = documentationText(record.documentation)
    if (documentation !== undefined) segments.push(documentation)
    return segments.join(' — ')
  })
  if (list !== undefined && list.isIncomplete === true) {
    lines.push('(incomplete: the server may return more items)')
  }
  return lines.join('\n')
}

/**
 * 把一条 location（Location 或 LocationLink）格式化成 `uri:line:character`。
 * @param value - location result。
 * @returns 文本；缺 uri 时给出明确说明而不是空串。
 */
function formatLocation(value: unknown): string {
  const record = isRecord(value) ? value : {}
  const uri = typeof record.uri === 'string'
    ? record.uri
    : typeof record.targetUri === 'string' ? record.targetUri : undefined
  if (uri === undefined) return '(location without uri)'
  const range = isRecord(record.range)
    ? record.range
    : isRecord(record.targetSelectionRange)
      ? record.targetSelectionRange
      : isRecord(record.targetRange) ? record.targetRange : undefined
  const start = rangeStart(range)
  return `${uri}:${start.line}:${start.character}`
}

/**
 * 把引用/定义结果格式化成每行一个位置。
 * @param value - references 或 definition 结果。
 * @param empty - 服务器明确返回空时的文本。
 * @returns 文本。
 */
function formatLocations(value: unknown, empty: string): string {
  if (value === null || value === undefined) return empty
  const items = Array.isArray(value) ? value : [value]
  if (items.length === 0) return empty
  return items.map(formatLocation).join('\n')
}

/**
 * 收集 WorkspaceEdit 里的文本编辑。
 *
 * 同时接受 `documentChanges`（TextDocumentEdit 数组）与 `changes`（uri → TextEdit[]），
 * 其它类型的 documentChanges（建/删/改名文件）不是文本编辑，忽略。两条路径都出现时
 * 先 output documentChanges，再补 changes。
 * @param value - WorkspaceEdit。
 * @returns 已换算成 1-based 位置的编辑。
 */
function collectWorkspaceEdits(value: unknown): readonly {
  readonly uri: string
  readonly range: unknown
  readonly newText: string
}[] {
  if (!isRecord(value)) return []
  const edits: { uri: string; range: unknown; newText: string }[] = []
  const pushEdits = (uri: unknown, entries: unknown): void => {
    if (typeof uri !== 'string' || !Array.isArray(entries)) return
    for (const entry of entries) {
      if (!isRecord(entry)) continue
      if (typeof entry.newText !== 'string') continue
      edits.push({ uri, range: entry.range, newText: entry.newText })
    }
  }
  if (Array.isArray(value.documentChanges)) {
    for (const change of value.documentChanges) {
      if (!isRecord(change) || !isRecord(change.textDocument)) continue
      pushEdits(change.textDocument.uri, change.edits)
    }
  }
  if (isRecord(value.changes)) {
    for (const [uri, entries] of Object.entries(value.changes)) pushEdits(uri, entries)
  }
  return edits
}

/**
 * 把 WorkspaceEdit 格式化成每行一条编辑：`uri:startLine:startChar-endLine:endChar → newText`。
 *
 * 多行 newText 里的换行写成 `\n` 字面量，保证一条编辑仍占一行；空编辑给 `(no edits)`。
 * @param value - WorkspaceEdit。
 * @returns 文本。
 */
function formatWorkspaceEdit(value: unknown): string {
  const edits = collectWorkspaceEdits(value)
  if (edits.length === 0) return '(no edits)'
  const lines = edits.map((edit) => {
    const start = rangeStart(edit.range)
    const end = rangeEnd(edit.range)
    const text = edit.newText.replace(/\r?\n/g, '\\n')
    return `${edit.uri}:${start.line}:${start.character}-${end.line}:${end.character} → ${text}`
  })
  return lines.join('\n')
}

/**
 * 把文档符号按层级格式化；`children` 递归缩进两格。
 *
 * 接受 DocumentSymbol（`range` + 可选的 `children`，位置属于当前文件）与
 * SymbolInformation（`location.uri` + `location.range`，扁平）。`detail` 附在行尾。
 * @param value - documentSymbol result。
 * @param fileUri - 当前文件的 URI，供 DocumentSymbol 使用。
 * @returns 文本；空结果给 `(no symbols)`。
 */
function formatDocumentSymbols(value: unknown, fileUri: string): string {
  if (!Array.isArray(value) || value.length === 0) return '(no symbols)'
  const lines: string[] = []
  const walk = (entries: readonly unknown[], depth: number): void => {
    const indent = '  '.repeat(depth)
    for (const entry of entries) {
      const symbol = isRecord(entry) ? entry : {}
      const name = typeof symbol.name === 'string' && symbol.name !== '' ? symbol.name : '(anonymous)'
      const location = isRecord(symbol.location) ? symbol.location : undefined
      const uri = typeof location?.uri === 'string' ? location.uri : fileUri
      const range = isRecord(symbol.range) ? symbol.range : location?.range
      const start = rangeStart(range)
      const detail = typeof symbol.detail === 'string' && symbol.detail !== ''
        ? ` — ${oneLine(symbol.detail, 60)}`
        : ''
      lines.push(`${indent}- ${name} [${kindName(SYMBOL_KIND_NAMES, symbol.kind)}] ${uri}:${start.line}:${start.character}${detail}`)
      if (Array.isArray(symbol.children)) walk(symbol.children, depth + 1)
    }
  }
  walk(value, 0)
  return lines.join('\n')
}

/**
 * 把工作区符号格式化成每行一个符号：`name [kind] uri:line:character`。
 *
 * `WorkspaceSymbol.location` 可能只有 uri（没有 range），这时只输出 uri。
 * @param value - workspace/symbol result。
 * @returns 文本；空结果给 `(no symbols)`。
 */
function formatWorkspaceSymbols(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return '(no symbols)'
  const lines = value.map((entry) => {
    const symbol = isRecord(entry) ? entry : {}
    const name = typeof symbol.name === 'string' && symbol.name !== '' ? symbol.name : '(anonymous)'
    const location = isRecord(symbol.location) ? symbol.location : undefined
    const uri = typeof location?.uri === 'string' ? location.uri : '(no uri)'
    const range = location?.range
    const rendered = isRecord(range)
      ? (() => {
        const start = rangeStart(range)
        return `${uri}:${start.line}:${start.character}`
      })()
      : uri
    return `${name} [${kindName(SYMBOL_KIND_NAMES, symbol.kind)}] ${rendered}`
  })
  return lines.join('\n')
}

/**
 * 按扩展名选择服务器。
 *
 * 扩展名精确匹配优先；配置里没写 `extensions` 的服务器是兜底（匹配所有文件）。
 * 两者都没有时抛错——把文件交给一个不负责它的服务器比报错更糟。
 * @param servers - 已启动的连接。
 * @param path - 文件路径。
 * @returns 连接。
 */
function pick(servers: readonly ServerConnection[], path: string): ServerConnection {
  const extension = extname(path)
  const match = servers.find((server) => server.config.extensions?.includes(extension) === true)
  const catchAll = servers.find((server) => server.config.extensions === undefined)
  const chosen = match ?? catchAll
  if (chosen !== undefined) return chosen
  const configured = servers
    .map((server) => `${server.config.name}: ${server.config.extensions?.join(', ') ?? '*'}`)
    .join('; ')
  throw new Error(`no lsp server handles "${extension === '' ? '(no extension)' : extension}" (configured: ${configured})`)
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

  /**
   * 读取工具输入并确认是对象。
   * @param input - 工具调用参数。
   * @returns 参数对象。
   */
  const inputOf = (input: unknown): Record<string, unknown> => {
    if (!isRecord(input)) throw new Error('input must be an object')
    return input
  }

  /**
   * 读一个必填的非空字符串字段。
   * @param value - 参数对象。
   * @param key - 字段名。
   * @returns 字段值。
   */
  const stringField = (value: Record<string, unknown>, key: string): string => {
    const field = value[key]
    if (typeof field !== 'string' || field === '') throw new Error(`"${key}" must be a non-empty string`)
    return field
  }

  /**
   * 能力门：服务器没声明对应能力时抛明确错误，调用方因此不会发出请求。
   * @param server - 选中的服务器。
   * @param method - 即将请求的 LSP 方法名，只用于错误信息。
   * @param capability - `initialize` 结果里的能力键。
   */
  const requireCapability = (server: ServerConnection, method: string, capability: string): void => {
    if (server.client.supports(capability)) return
    throw new Error(
      `lsp server "${server.config.name}" does not support ${method} (${capability} is not declared)`,
    )
  }

  // 服务器声明的补全触发字符并到工具说明里：模型据此决定何时带 triggerCharacter。
  const triggerCharacters = [...new Set(
    servers.flatMap((server) => [...server.client.completionTriggerCharacters()]),
  )]
  const triggerHint = triggerCharacters.length === 0
    ? ''
    : ` Configured trigger characters: ${triggerCharacters.map((char) => JSON.stringify(char)).join(', ')}.`

  const completionTool: ToolDefinition = {
    name: 'lsp_completion',
    description: `List completion items at a 1-based line/character. Pass triggerCharacter (a single character) when the server would auto-trigger; requires the completionProvider capability.${triggerHint}`,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        line: { type: 'number' },
        character: { type: 'number' },
        triggerCharacter: { type: 'string' },
      },
      required: ['path', 'line', 'character'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      const value = inputOf(input)
      const file = fileOf(stringField(value, 'path'))
      const { line, character } = position(value)
      const server = pick(servers, file)
      requireCapability(server, 'textDocument/completion', 'completionProvider')
      let trigger: string | undefined
      if (value.triggerCharacter !== undefined) {
        if (typeof value.triggerCharacter !== 'string' || [...value.triggerCharacter].length !== 1) {
          throw new Error('"triggerCharacter" must be a single character')
        }
        trigger = value.triggerCharacter
      }
      server.client.open(file, languageOf(file), await readText(file))
      return { content: formatCompletion(await server.client.completion(file, line, character, trigger)) }
    },
  }

  const referencesTool: ToolDefinition = {
    name: 'lsp_references',
    description: 'List references at a 1-based line/character. includeDeclaration defaults to true; requires the referencesProvider capability.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        line: { type: 'number' },
        character: { type: 'number' },
        includeDeclaration: { type: 'boolean' },
      },
      required: ['path', 'line', 'character'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      const value = inputOf(input)
      const file = fileOf(stringField(value, 'path'))
      const { line, character } = position(value)
      const server = pick(servers, file)
      requireCapability(server, 'textDocument/references', 'referencesProvider')
      let includeDeclaration = true
      if (value.includeDeclaration !== undefined) {
        if (typeof value.includeDeclaration !== 'boolean') {
          throw new Error('"includeDeclaration" must be a boolean')
        }
        includeDeclaration = value.includeDeclaration
      }
      server.client.open(file, languageOf(file), await readText(file))
      const result = await server.client.references(file, line, character, includeDeclaration)
      return { content: formatLocations(result, '(no references)') }
    },
  }

  const renameTool: ToolDefinition = {
    name: 'lsp_rename',
    description: 'Compute a rename WorkspaceEdit at a 1-based line/character. Returns the edits only and never modifies files; requires the renameProvider capability.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        line: { type: 'number' },
        character: { type: 'number' },
        newName: { type: 'string' },
      },
      required: ['path', 'line', 'character', 'newName'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      const value = inputOf(input)
      const file = fileOf(stringField(value, 'path'))
      const { line, character } = position(value)
      const newName = stringField(value, 'newName')
      const server = pick(servers, file)
      requireCapability(server, 'textDocument/rename', 'renameProvider')
      server.client.open(file, languageOf(file), await readText(file))
      return { content: formatWorkspaceEdit(await server.client.rename(file, line, character, newName)) }
    },
  }

  const documentSymbolsTool: ToolDefinition = {
    name: 'lsp_document_symbols',
    description: 'List the symbol tree of a file (hierarchy preserved). Requires the documentSymbolProvider capability.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      const value = inputOf(input)
      const file = fileOf(stringField(value, 'path'))
      const server = pick(servers, file)
      requireCapability(server, 'textDocument/documentSymbol', 'documentSymbolProvider')
      server.client.open(file, languageOf(file), await readText(file))
      const result = await server.client.documentSymbols(file)
      return { content: formatDocumentSymbols(result, pathToFileURL(file).href) }
    },
  }

  const workspaceSymbolsTool: ToolDefinition = {
    name: 'lsp_workspace_symbols',
    description: 'Search workspace symbols by query. Requires the workspaceSymbolProvider capability; no request is sent without it.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      const value = inputOf(input)
      if (typeof value.query !== 'string') throw new Error('"query" must be a string')
      const server = servers.find((entry) => entry.client.supports('workspaceSymbolProvider'))
      if (server === undefined) {
        const names = servers.map((entry) => `"${entry.config.name}"`).join(', ')
        throw new Error(
          `no lsp server supports workspace/symbol (workspaceSymbolProvider is not declared by ${names})`,
        )
      }
      return { content: formatWorkspaceSymbols(await server.client.workspaceSymbols(value.query)) }
    },
  }

  const tools = [
    hoverTool,
    definitionTool,
    diagnosticsTool,
    completionTool,
    referencesTool,
    renameTool,
    documentSymbolsTool,
    workspaceSymbolsTool,
  ]
  for (const tool of tools) disposers.push(ctx.tools.declare(tool))
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
    for (const server of servers) server.client.close()
  }
}
