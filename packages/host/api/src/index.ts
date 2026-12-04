/**
 * harness HTTP API：只处理 `/api/*`，不拥有页面、端口或 harness 组装。
 *
 * 客户端（Web/桌面/SDK）可以复用这些路由；鉴权、并发与 SSE 生命周期都在
 * 这个包里，静态页面留在宿主。会话状态来自传入的 `Harness`。
 *
 * @module @new-harness/host-api
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { IMAGE_MEDIA_TYPES } from '@new-harness/attachment'
import type { FileAttachmentRef, ImageAttachmentRef, ImageMediaType } from '@new-harness/attachment'
import type { Harness, ModelSelection } from '@new-harness/base'
import { projectTurns } from '@new-harness/session-projection'
import type { TurnSummary } from '@new-harness/session-projection'
import type { ApprovalBroker } from './approval.ts'
import { isLoopbackHostHeader, isSameOriginRequest, isStateChangingMethod } from './origin.ts'

export * from './approval.ts'
export * from './origin.ts'

/** `GET /api/status` 的状态载荷。 */
export interface StatusPayload {
  /** 载荷版本；当前为 1。 */
  readonly schemaVersion: 1
  /** 当前会话 id。 */
  readonly sessionId: string
  /** harness home。 */
  readonly home: string
  /** 工具工作目录。 */
  readonly cwd: string
  /** 默认模型名。 */
  readonly model: string
  /** 默认 provider 名。 */
  readonly provider: string
  /** 是否还能接收新消息。 */
  readonly accepting: boolean
  /** 是否正在关闭。 */
  readonly closing: boolean
  /** 会话存储是否健康。 */
  readonly storageHealthy: boolean
  /** 当前会话是否处于计划模式；宿主不报告时省略。 */
  readonly plan?: boolean
}

/**
 * `GET /api/models` 里一个模型的能力元数据。
 *
 * 字段与 LLM 包的模型目录对齐；声明方没给的字段不出现在 JSON 里，这里也不补默认值。
 */
export interface ModelsProviderModel {
  /** provider 理解的模型名。 */
  readonly id: string
  /** 给用户看的名称。 */
  readonly label?: string
  /** 上下文窗口。 */
  readonly contextWindow?: number
  /** 单次输出上限。 */
  readonly maxOutputTokens?: number
  /** 可用推理力度。 */
  readonly reasoningEfforts?: readonly { readonly id: string; readonly label?: string }[]
  /** 接受的输入模态。 */
  readonly inputModalities?: readonly ('text' | 'image')[]
  /** 追加系统提示词的位置策略。 */
  readonly systemPromptUpdate?: 'in-history' | 'leading'
}

/**
 * `GET /api/models` 里的一个 provider 及其模型目录。
 *
 * 形状是 LLM 注册表 `LlmProviderInfo` 的结构子集；host-api 不依赖 llm 包，
 * 由宿主把注册表视图投影成这个形状。
 */
export interface ModelsProviderInfo {
  /** provider 身份。 */
  readonly id: string
  /** 给用户看的名称。 */
  readonly label?: string
  /** 当前是否可用；配置校验失败时为 false。 */
  readonly configured: boolean
  /** 配置失败的原因；可用时省略。 */
  readonly error?: string
  /** 该 provider 的模型目录。 */
  readonly models: readonly ModelsProviderModel[]
}

/** `GET /api/models` 的模型目录。 */
export interface ModelsPayload {
  /** 载荷版本；当前为 1。 */
  readonly schemaVersion: 1
  /** 默认路由。 */
  readonly default: { readonly model: string; readonly provider: string }
  /** 可选的主路由列表。 */
  readonly primaryRoutes: readonly { readonly name: string; readonly model: string; readonly provider: string }[]
  /**
   * 当前会话的模型选择；宿主不提供时省略。
   *
   * 与 `default` 不同：`default` 是配置面的默认路由，这里是会话实际在用的
   * provider / 模型 / 推理力度（切换过之后与默认不同）。
   */
  readonly selection?: ModelSelection
  /** 已挂载的 provider 与模型目录；宿主不提供时省略。 */
  readonly providers?: readonly ModelsProviderInfo[]
  /**
   * profile 的 `llm.json` 诊断，例如 `llm.json: unknown provider "local-proxy"`。
   *
   * 与 `Harness.llmWarnings` 同源；没有诊断时是空数组，宿主不提供时省略。
   */
  readonly llmWarnings?: readonly string[]
}

/** 目录树里的一个条目。 */
export interface TreeEntry {
  /** 文件名。 */
  readonly name: string
  /** 相对 cwd 的路径。 */
  readonly path: string
  /** 是否为目录。 */
  readonly directory: boolean
  /** 是否为符号链接。 */
  readonly link: boolean
}

/** `GET /api/tree` 的目录载荷。 */
export interface TreePayload {
  /** 一层目录项。 */
  readonly entries: readonly TreeEntry[]
  /** 条目超过上限时被截断。 */
  readonly truncated: boolean
}

/** `GET /api/file` 的文件载荷。 */
export interface FilePayload {
  /** 文件文本。 */
  readonly text: string
}

/**
 * `POST /api/attachments` 的响应体。
 *
 * 引用是纯 JSON；字节已经按内容寻址落在 harness home 的附件存储里。图片与
 * 文件的引用形状不同：图片可能带宽高，文件一定带展示名。
 */
export interface AttachmentPayload {
  /** 已持久化的图片或文件引用。 */
  readonly ref: ImageAttachmentRef | FileAttachmentRef
}

/** 单个 chat 请求允许的内容块数；防止客户端一次塞入过多附件引用。 */
const MAX_CHAT_BLOCKS = 32

/**
 * 判断值是否为非数组的普通对象。
 * @param value - 待判断的值。
 * @returns 是普通对象时为 true。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 判断值是否为附件 seam 认识的图片 MIME 类型。
 * @param value - 待判断的值。
 * @returns 是图片 MIME 时为 true。
 */
function isImageMediaType(value: unknown): value is ImageMediaType {
  return typeof value === 'string' && IMAGE_MEDIA_TYPES.some((entry) => entry === value)
}

/**
 * 校验客户端给出的图片引用形状。
 *
 * 只校验引用可安全转成 JSON 并交给 attachments 读取；内容是否真的存在由
 * `has()` / `read()` 决定。
 * @param value - 请求里的引用。
 * @returns 收窄后的引用；形状不合法时为 undefined。
 */
function imageRefOf(value: unknown): ImageAttachmentRef | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.id !== 'string' || value.id === '') return undefined
  if (!isImageMediaType(value.mediaType)) return undefined
  if (typeof value.size !== 'number' || !Number.isFinite(value.size) || value.size < 0) return undefined
  if (typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256)) return undefined
  if (value.name !== undefined && typeof value.name !== 'string') return undefined
  return Object.freeze({
    id: value.id,
    mediaType: value.mediaType,
    size: value.size,
    sha256: value.sha256,
    ...(value.name === undefined ? {} : { name: value.name }),
  })
}

/**
 * 校验客户端给出的文件引用形状。
 *
 * 文件不限图片白名单，只要求 mediaType 形如 `type/subtype`；内容是否真的
 * 存在由 `readFile()` 决定。
 * @param value - 请求里的引用。
 * @returns 收窄后的引用；形状不合法时为 undefined。
 */
function fileRefOf(value: unknown): FileAttachmentRef | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.id !== 'string' || value.id === '') return undefined
  if (typeof value.mediaType !== 'string' || !/^[^\s/]+\/[^\s/]+$/.test(value.mediaType)) return undefined
  if (typeof value.size !== 'number' || !Number.isFinite(value.size) || value.size < 0) return undefined
  if (typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256)) return undefined
  if (typeof value.name !== 'string' || value.name === '') return undefined
  return Object.freeze({
    id: value.id,
    mediaType: value.mediaType,
    size: value.size,
    sha256: value.sha256,
    name: value.name,
  })
}

/** `blocks` 里的一条图片块；只带引用，字节由附件服务提供。 */
export interface ChatImageBlock {
  /** 块类型判别字段。 */
  readonly type: 'image'
  /** 已上传图片的引用。 */
  readonly attachment: ImageAttachmentRef
}

/** `blocks` 里的一条文件块；只带引用，字节由附件服务提供。 */
export interface ChatFileBlock {
  /** 块类型判别字段。 */
  readonly type: 'file'
  /** 已上传文件的引用。 */
  readonly attachment: FileAttachmentRef
}

/** `POST /api/chat` 接受的一条内容块：文本、图片引用或文件引用。 */
export type ChatRequestBlock =
  | { readonly type: 'text'; readonly text: string }
  | ChatImageBlock
  | ChatFileBlock

/** `blocks` 校验结果：成功时给出块与拼好的文本。 */
type ParsedChatBlocks =
  | { readonly blocks: readonly ChatRequestBlock[]; readonly text: string }
  | { readonly error: string }

/**
 * 校验 `POST /api/chat` 的 `blocks`。
 *
 * 约束：非空数组、块数上限、每块类型已知、图片/文件引用形状合法；整体必须
 * 含非空文本块或至少一份附件。文本块原顺序拼成扁平 `content`。
 * @param value - 请求里的 `blocks`。
 * @returns 内容块与扁平文本，或一条可直接返回给客户端的错误。
 */
function parseChatBlocks(value: unknown): ParsedChatBlocks {
  if (!Array.isArray(value) || value.length === 0) return { error: 'blocks must be a non-empty array' }
  if (value.length > MAX_CHAT_BLOCKS) {
    return { error: `blocks must contain at most ${MAX_CHAT_BLOCKS} entries` }
  }
  const blocks: ChatRequestBlock[] = []
  let text = ''
  let hasAttachment = false
  for (const [index, block] of value.entries()) {
    if (!isRecord(block)) return { error: `blocks[${index}] must be an object` }
    if (block.type === 'text') {
      if (typeof block.text !== 'string') return { error: `blocks[${index}].text must be a string` }
      if (block.text === '') continue
      blocks.push({ type: 'text', text: block.text })
      text += block.text
      continue
    }
    if (block.type === 'image') {
      const attachment = imageRefOf(block.attachment)
      if (attachment === undefined) return { error: `blocks[${index}].attachment is not a valid image reference` }
      blocks.push({ type: 'image', attachment })
      hasAttachment = true
      continue
    }
    if (block.type === 'file') {
      const attachment = fileRefOf(block.attachment)
      if (attachment === undefined) return { error: `blocks[${index}].attachment is not a valid file reference` }
      blocks.push({ type: 'file', attachment })
      hasAttachment = true
      continue
    }
    return { error: `blocks[${index}].type must be "text", "image" or "file"` }
  }
  if (text.trim() === '' && !hasAttachment) return { error: 'blocks must contain non-empty text or an attachment' }
  return { blocks, text }
}

/**
 * 附件错误码到 HTTP 状态码的映射；未知错误统一 400。
 * @param error - 附件服务抛出的错误。
 * @returns 状态码。
 */
function attachmentErrorStatus(error: unknown): number {
  const code = isRecord(error) ? error.code : undefined
  if (code === 'UNSUPPORTED_MEDIA_TYPE') return 415
  if (code === 'TOO_LARGE') return 413
  if (code === 'QUOTA_EXCEEDED') return 507
  return 400
}

/** 一个模型在会话里的用量与成本。 */
export interface UsageModelRow {
  /** 模型 id。 */
  readonly model: string
  /** 调用次数。 */
  readonly calls: number
  /** 累计输入 token。 */
  readonly inputTokens: number
  /** 累计输出 token。 */
  readonly outputTokens: number
  /** 成本；价格表没有该模型时省略。 */
  readonly total?: number
}

/** 一个构成模式节点在会话里的 token 用量。 */
export interface UsageNodeRow {
  /** 节点 id；无法归属时为 `(unattributed)`。 */
  readonly node: string
  /** 节点类型；日志没有 phase 时省略。 */
  readonly phase?: string
  /** 落在该节点的模型调用次数。 */
  readonly calls: number
  /** 累计输入 token。 */
  readonly inputTokens: number
  /** 累计输出 token。 */
  readonly outputTokens: number
}

/** `GET /api/usage` 的会话用量。 */
export interface UsagePayload {
  /** 载荷版本；当前为 1。 */
  readonly schemaVersion: 1
  /** 会话 id。 */
  readonly sessionId: string
  /** 有 usage 的模型调用次数。 */
  readonly calls: number
  /** 累计输入 token。 */
  readonly inputTokens: number
  /** 累计输出 token。 */
  readonly outputTokens: number
  /** 金额单位；价格表缺失时省略。 */
  readonly currency?: string
  /** 有价格的模型成本之和；没有可计价调用时省略。 */
  readonly total?: number
  /** 按模型的用量，按模型 id 升序。 */
  readonly models: readonly UsageModelRow[]
  /** 按构成模式节点的用量，按 token 总量降序。 */
  readonly byNode: readonly UsageNodeRow[]
  /** 查不到价格的调用数。 */
  readonly unknownCalls: number
}

/** `createHarnessApi()` 的选项。 */
export interface HarnessApiOptions {
  /** 当前 harness，或返回当前 harness 的函数（多会话宿主）。 */
  readonly harness: Harness | (() => Harness)
  /** 鉴权回调；返回 false 时 API 统一 401。缺省放行。 */
  readonly authorize?: (request: IncomingMessage) => boolean
  /**
   * 只接受 loopback 的 `Host`（默认本地部署开启）。
   *
   * 开启时 `Host` 必须是 `127.0.0.1`、`localhost` 或 `[::1]`（可带端口），否则
   * 一律 403。它挡的是 DNS rebinding：`Origin` 与 `Host` 的等值比对挡不住
   * 「同一个 evil.com 既写在 Origin 又写在 Host」。非 loopback 部署应改用
   * token，而不是关掉这条。
   */
  readonly requireLoopbackHost?: boolean
  /** JSON 请求体上限；默认 1 MiB。 */
  readonly maxBodyBytes?: number
  /**
   * 列出已保存会话；提供时启用 `GET /api/sessions`。
   *
   * `provider` / `model` / `reasoningEffort` 是会话当前的模型选择，客户端用它
   * 直接显示模型控件而不用打开会话正文；后端没有这些字段时省略。
   */
  readonly listSessions?: () => Promise<readonly {
    id: string
    title?: string
    updatedAt: number
    provider?: string
    model?: string
    reasoningEffort?: string
    plan?: boolean
  }[]>
  /** 列出 agent 模式；提供时启用 `GET /api/modes`。 */
  readonly listModes?: () => Promise<readonly { name: string; description?: string; builtin?: boolean; nodes?: number }[]>
  /** 新建/切换会话；提供时启用 `POST /api/session`。 */
  readonly switchSession?: (target: { sessionId?: string; preset?: string }) => Promise<{ sessionId: string }>
  /** 校验一段模式文本；提供时启用 `POST /api/modes/validate`。返回任意可序列化摘要。 */
  readonly validateMode?: (name: string, content: string) => unknown
  /** 审批经纪人；提供时启用 SSE approval 与 `POST /api/approval`。 */
  readonly approvalBroker?: ApprovalBroker
  /** 列出已加载插件；提供时启用 `GET /api/plugins`。 */
  readonly listPlugins?: () => readonly { name: string; version?: string; status?: string; error?: string }[]
  /** 按会话 id 取已打开的 harness；提供时启用 `x-session-id` 路由。 */
  readonly harnessFor?: (sessionId: string) => Harness | undefined
  /** 重载一个插件；提供时启用 `POST /api/plugins/reload`。 */
  readonly reloadPlugin?: (name: string) => Promise<unknown>
  /** 禁用一个插件；提供时启用 `POST /api/plugins/disable`。 */
  readonly disablePlugin?: (name: string) => Promise<unknown>
  /** 启用一个插件；提供时启用 `POST /api/plugins/enable`。 */
  readonly enablePlugin?: (name: string) => Promise<unknown>
  /** 读取模式原文；提供时启用 `GET /api/modes/:name`。 */
  readonly readMode?: (name: string) => Promise<{ name: string; content: string } | undefined>
  /** 保存模式；提供时启用 `POST /api/modes`。 */
  readonly saveMode?: (name: string, content: string) => Promise<unknown>
  /** 删除模式；提供时启用 `DELETE /api/modes/:name`。 */
  readonly deleteMode?: (name: string) => Promise<boolean>
  /** 列出活跃 subagent；提供时启用 `GET /api/subagents`。 */
  readonly listSubagents?: () => readonly { childId: string; parentId: string; name: string; depth: number; preset?: string }[]
  /** 停止 subagent；提供时启用 `POST /api/subagents/stop`。 */
  readonly stopSubagent?: (childId: string) => Promise<boolean>
  /** 读取子 agent 默认 mode；提供时启用 `GET /api/subagents/mode`。 */
  readonly childMode?: () => Promise<{ defaultPreset?: string }>
  /** 写入子 agent 默认 mode；提供时启用 `POST /api/subagents/mode`。 */
  readonly setChildMode?: (preset: string | undefined) => Promise<void>
  /** 当前状态；提供时启用 `GET /api/status`。 */
  readonly status?: () => StatusPayload
  /** 模型目录；提供时启用 `GET /api/models`。 */
  readonly models?: () => ModelsPayload
  /** 会话用量；提供时启用 `GET /api/usage`。 */
  readonly usage?: () => UsagePayload
  /**
   * 会话轮次；提供时启用 `GET /api/history`。
   *
   * 每一轮都带 `events`（该轮的原始 record 事件切片），客户端靠它重放工具卡、
   * 错误与 usage，而不是只按摘要文本回放。
   */
  readonly history?: () => readonly TurnSummary[]
  /** 列一层目录（path 相对 cwd）；提供时启用 `GET /api/tree`。 */
  readonly tree?: (path: string) => Promise<TreePayload>
  /** 读一个文本文件（path 相对 cwd）；提供时启用 `GET /api/file`。 */
  readonly file?: (path: string) => Promise<FilePayload>
}

/** 一个 API 处理器。 */
export interface HarnessApi {
  /**
   * 处理一个 HTTP 请求。
   * @param request - 请求。
   * @param response - 响应。
   */
  handle(request: IncomingMessage, response: ServerResponse): Promise<void>
}

/**
 * 写一个 SSE 事件。
 * @param response - 响应。
 * @param event - 事件名。
 * @param data - JSON 数据。
 */
function sse(response: ServerResponse, event: string, data: unknown): void {
  response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

/**
 * 读取原始请求体。
 * @param request - 请求。
 * @param maxBytes - 上限。
 * @returns 字节。
 */
async function bodyBytes(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.byteLength
    if (total > maxBytes) throw new Error('request body too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

/**
 * 读取 JSON 请求体。
 * @param request - 请求。
 * @param maxBytes - 上限。
 * @returns 文本。
 */
async function bodyOf(request: IncomingMessage, maxBytes: number): Promise<string> {
  return (await bodyBytes(request, maxBytes)).toString('utf8')
}

/**
 * 写 JSON 响应。
 * @param response - 响应。
 * @param status - 状态码。
 * @param value - JSON 值。
 */
function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value) + '\n')
}

/**
 * 创建 API 处理器。
 * @param options - harness、目录、鉴权与大小限制。
 * @returns 处理器。
 */
export function createHarnessApi(options: HarnessApiOptions): HarnessApi {
  const source = options.harness
  const getHarness: () => Harness = typeof source === 'function' ? source : () => source
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024
  const authorize = options.authorize ?? (() => true)
  const busySessions = new Set<string>()

  /**
   * 从 header 或 query 取请求指定的会话 id。
   * @param request - 请求。
   * @param url - 已解析 URL。
   * @returns 会话 id；未指定时为 undefined。
   */
  const requestedSession = (request: IncomingMessage, url: URL): string | undefined => {
    const raw = request.headers['x-session-id']
    const header = Array.isArray(raw) ? raw[0] : raw
    const fromHeader = typeof header === 'string' && header.length > 0 ? header : undefined
    return fromHeader ?? url.searchParams.get('sessionId') ?? undefined
  }

  /**
   * 解析请求目标 harness。
   * @param request - 请求。
   * @param url - 已解析 URL。
   * @returns harness；指定了未知会话时为 undefined。
   */
  const harnessForRequest = (request: IncomingMessage, url: URL): Harness | undefined => {
    const sessionId = requestedSession(request, url)
    if (sessionId === undefined || options.harnessFor === undefined) return getHarness()
    return options.harnessFor(sessionId)
  }

  const chat = async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> => {
    const harness = harnessForRequest(request, url)
    if (harness === undefined) {
      json(response, 404, { error: 'session not open' })
      return
    }
    if (busySessions.has(harness.sessionId)) {
      json(response, 409, { error: 'agent is busy' })
      return
    }
    let message: string
    let blocks: readonly ChatRequestBlock[] | undefined
    try {
      const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { message?: unknown; blocks?: unknown }
      if (parsed.blocks !== undefined) {
        // blocks 优先：文本块拼成扁平 content，message 只在没有 blocks 时使用。
        const parsedBlocks = parseChatBlocks(parsed.blocks)
        if ('error' in parsedBlocks) {
          json(response, 400, { error: parsedBlocks.error })
          return
        }
        message = parsedBlocks.text
        blocks = parsedBlocks.blocks
      } else {
        if (typeof parsed.message !== 'string' || parsed.message.trim().length === 0) {
          json(response, 400, { error: 'message must be a non-empty string' })
          return
        }
        message = parsed.message
      }
    } catch (error) {
      json(response, 400, { error: error instanceof Error ? error.message : String(error) })
      return
    }

    busySessions.add(harness.sessionId)
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    const disposers: Array<() => void> = []
    let finished = false
    const onClose = (): void => {
      if (finished) return
      finished = true
      options.approvalBroker?.denyAll()
      harness.agent.cancel({ kind: 'user' })
    }
    request.on('close', onClose)
    const offApproval = options.approvalBroker?.onPrompt((prompt) => {
      if (!finished && (prompt.sessionId === undefined || prompt.sessionId === harness.sessionId)) {
        sse(response, 'approval', prompt)
      }
    })
    if (offApproval !== undefined) disposers.push(offApproval)
    // 计划评审与命令审批走同一条 SSE 通道；事件带 `kind: 'plan'` 与计划原文，
    // 客户端用同一个 `POST /api/approval` 回应（allow=true 表示批准）。
    const offPlanReview = options.approvalBroker?.onPlanPrompt((prompt) => {
      if (!finished && (prompt.sessionId === undefined || prompt.sessionId === harness.sessionId)) {
        sse(response, 'approval', prompt)
      }
    })
    if (offPlanReview !== undefined) disposers.push(offPlanReview)
    disposers.push(harness.ctx.on('loop/delta', (_agent, text) => {
      if (!finished) sse(response, 'delta', { text })
    }))
    disposers.push(harness.ctx.on('record/append', (record, event) => {
      if (finished || record.id !== harness.record.id) return
      if (event.type === 'assistant/message') {
        const data = event.data as {
          toolCalls?: readonly { callId: string; name: string; arguments: string }[]
          blocks?: readonly unknown[]
        }
        // 先发 assistant 的图片块：客户端把它们挂到当前 assistant 气泡上；工具
        // 事件随后到达时会关闭这条 assistant 消息。老客户端忽略这个事件。
        if (data.blocks !== undefined && data.blocks.length > 0) {
          sse(response, 'assistant-blocks', { blocks: data.blocks })
        }
        // 带上 callId 与参数：客户端按 callId 配对结果，历史回放才能和实时一致。
        for (const call of data.toolCalls ?? []) {
          sse(response, 'tool', { callId: call.callId, name: call.name, arguments: call.arguments })
        }
      } else if (event.type === 'tool/result') {
        const data = event.data as {
          callId: string
          content: string
          isError?: boolean
          blocks?: readonly unknown[]
        }
        // blocks 里只有图片引用：客户端用它在工具卡里渲染缩略图，老客户端忽略。
        sse(response, 'tool-result', {
          callId: data.callId,
          content: data.content,
          isError: data.isError === true,
          ...(data.blocks === undefined ? {} : { blocks: data.blocks }),
        })
      }
    }))
    disposers.push(harness.ctx.on('agent/error', (_agent, error) => {
      if (!finished) sse(response, 'error', { message: error instanceof Error ? error.message : String(error) })
    }))

    harness.agent.send({ content: message, ...(blocks === undefined ? {} : { blocks }) })
    try {
      await harness.agent.whenIdle()
    } catch (error) {
      if (!finished) sse(response, 'error', { message: error instanceof Error ? error.message : String(error) })
    }
    finished = true
    for (const dispose of disposers.splice(0)) dispose()
    request.off('close', onClose)
    options.approvalBroker?.denyAll()
    sse(response, 'done', { sessionId: harness.sessionId })
    response.end()
    busySessions.delete(harness.sessionId)
  }

  /**
   * `POST /api/attachments`：把 JSON 里的 base64 字节交给 `ctx.attachments`。
   *
   * body 里 `kind` 为 `'file'`、或省略 `kind` 且 `mediaType` 不是图片类型时按
   * 文件处理（走 `putFile()`），否则按图片处理（走 `put()`）。body 上限按图片
   * 与文件两者较大的单份上限换算成 base64 长度再加余量；附件错误按稳定 code
   * 映射成 400/413/415/507，调用方不需要解析错误文本。
   * @param request - 请求。
   * @param response - 响应。
   * @param harness - 目标会话的 harness。
   */
  const uploadAttachment = async (
    request: IncomingMessage,
    response: ServerResponse,
    harness: Harness,
  ): Promise<void> => {
    const service = harness.ctx.get('attachments')
    if (service === undefined) {
      json(response, 404, { error: 'attachments are not available in this session' })
      return
    }
    let raw: string
    try {
      raw = await bodyOf(
        request,
        Math.ceil(Math.max(service.maxBytes, service.maxFileBytes) * 4 / 3) + 64 * 1024,
      )
    } catch (error) {
      const tooLarge = error instanceof Error && /too large/i.test(error.message)
      json(response, tooLarge ? 413 : 400, {
        ...(tooLarge ? { code: 'TOO_LARGE' } : {}),
        error: error instanceof Error ? error.message : String(error),
      })
      return
    }
    let input: { mediaType: string; data: string; name?: string; file: boolean }
    try {
      const parsed = JSON.parse(raw) as {
        mediaType?: unknown
        data?: unknown
        name?: unknown
        kind?: unknown
      }
      if (typeof parsed.mediaType !== 'string' || typeof parsed.data !== 'string') {
        json(response, 400, { error: 'mediaType and data must be strings' })
        return
      }
      if (parsed.name !== undefined && typeof parsed.name !== 'string') {
        json(response, 400, { error: 'name must be a string' })
        return
      }
      if (parsed.kind !== undefined && parsed.kind !== 'image' && parsed.kind !== 'file') {
        json(response, 400, { error: 'kind must be "image" or "file"' })
        return
      }
      input = {
        mediaType: parsed.mediaType,
        data: parsed.data,
        ...(parsed.name === undefined ? {} : { name: parsed.name }),
        // 显式 kind 优先；省略时按 mediaType 是否图片类型判断。
        file: parsed.kind === 'file' || (parsed.kind === undefined && !isImageMediaType(parsed.mediaType)),
      }
    } catch (error) {
      json(response, 400, { error: error instanceof Error ? error.message : String(error) })
      return
    }
    try {
      const ref = input.file
        ? await service.putFile({
          mediaType: input.mediaType,
          data: input.data,
          name: input.name ?? 'file',
        })
        : await service.put({
          mediaType: input.mediaType,
          data: input.data,
          ...(input.name === undefined ? {} : { name: input.name }),
        })
      json(response, 200, { ref } satisfies AttachmentPayload)
    } catch (error) {
      json(response, attachmentErrorStatus(error), {
        error: error instanceof Error ? error.message : String(error),
        ...(isRecord(error) && typeof error.code === 'string' ? { code: error.code } : {}),
      })
    }
  }

  /**
   * `GET /api/attachments/<sha256>`：按内容地址读回图片或文件字节。
   *
   * 查询串 `mediaType` 给出时，非图片类型按文件读取（`readFile()`）；图片类型
   * 或没有 `mediaType` 时按允许的图片 MIME 依次 `has()`，第一个存在的即读取，
   * 因此旧客户端与图片缩略图路径不受影响。非法或缺失统一 404。内容寻址不会
   * 变化，因此响应可以标 `immutable`。
   * @param response - 响应。
   * @param url - 已解析的请求 URL。
   * @param harness - 目标会话的 harness。
   */
  const readAttachment = async (
    response: ServerResponse,
    url: URL,
    harness: Harness,
  ): Promise<void> => {
    const service = harness.ctx.get('attachments')
    if (service === undefined) {
      json(response, 404, { error: 'attachment not found' })
      return
    }
    const raw = url.pathname.slice('/api/attachments/'.length)
    let id: string
    try {
      id = decodeURIComponent(raw)
    } catch {
      json(response, 404, { error: 'attachment not found' })
      return
    }
    if (!/^[0-9a-f]{64}$/.test(id)) {
      json(response, 404, { error: 'attachment not found' })
      return
    }
    const requested = url.searchParams.get('mediaType')
    if (requested !== null && !isImageMediaType(requested)) {
      const name = url.searchParams.get('name')
      const ref: FileAttachmentRef = {
        id,
        mediaType: requested,
        size: 0,
        sha256: id,
        name: name === null || name === '' ? id : name,
      }
      try {
        const stored = await service.readFile(ref)
        const body = Buffer.from(stored.data, 'base64')
        response.writeHead(200, {
          'content-type': stored.mediaType,
          'content-length': body.byteLength,
          // 内容寻址：同一地址的字节永远不变。
          'cache-control': 'immutable',
        })
        response.end(body)
        return
      } catch {
        json(response, 404, { error: 'attachment not found' })
        return
      }
    }
    for (const mediaType of IMAGE_MEDIA_TYPES) {
      const ref: ImageAttachmentRef = { id, mediaType, size: 0, sha256: id }
      try {
        if (!(await service.has(ref))) continue
        const stored = await service.read(ref)
        const body = Buffer.from(stored.data, 'base64')
        response.writeHead(200, {
          'content-type': stored.mediaType,
          'content-length': body.byteLength,
          // 内容寻址：同一地址的字节永远不变。
          'cache-control': 'immutable',
        })
        response.end(body)
        return
      } catch {
        // 某个扩展名读失败时继续试其余类型；全都不行按 404 处理。
      }
    }
    json(response, 404, { error: 'attachment not found' })
  }

  return {
    async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
      try {
        // loopback 部署的 Host allowlist 先拦：DNS rebinding 的请求 Origin 与 Host
        // 是同一个外来域名，同源比对拦不住，只有 Host 名本身能区分。
        if (options.requireLoopbackHost === true && !isLoopbackHostHeader(request.headers.host)) {
          json(response, 403, { error: 'host not allowed' })
          return
        }
        // 跨站写请求先于鉴权拒绝：浏览器只要带了外来 Origin / Sec-Fetch-Site，
        // 无论是哪个宿主挂的 API，都不该继续往下走。缺这两个头的是 curl/SDK。
        if (isStateChangingMethod(request.method) && !isSameOriginRequest(request)) {
          json(response, 403, { error: 'cross-site request rejected' })
          return
        }
        if (!authorize(request)) {
          response.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
          response.end('unauthorized\n')
          return
        }
        const url = new URL(request.url ?? '/', 'http://localhost')
        if (request.method === 'GET' && url.pathname === '/api/session') {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          json(response, 200, {
            sessionId: harness.sessionId,
            home: harness.home,
            selection: harness.modelSelection,
            plan: harness.planMode,
          })
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/session/plan') {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          let active: boolean
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { active?: unknown }
            if (typeof parsed.active !== 'boolean') {
              json(response, 400, { error: 'active must be a boolean' })
              return
            }
            active = parsed.active
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          // 运行中允许切换：语义是下一次请求生效，正在执行的请求不受影响。
          try {
            const plan = await harness.setPlanMode(active)
            json(response, 200, { sessionId: harness.sessionId, plan })
          } catch (error) {
            json(response, 500, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/session/model') {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          let next: ModelSelection
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as {
              provider?: unknown
              model?: unknown
              reasoningEffort?: unknown
            }
            if (typeof parsed.provider !== 'string' || parsed.provider.trim() === '') {
              json(response, 400, { error: 'provider must be a non-empty string' })
              return
            }
            if (typeof parsed.model !== 'string' || parsed.model.trim() === '') {
              json(response, 400, { error: 'model must be a non-empty string' })
              return
            }
            if (
              parsed.reasoningEffort !== undefined
              && (typeof parsed.reasoningEffort !== 'string' || parsed.reasoningEffort.trim() === '')
            ) {
              json(response, 400, { error: 'reasoningEffort must be a non-empty string or omitted' })
              return
            }
            next = {
              provider: parsed.provider,
              model: parsed.model,
              ...(parsed.reasoningEffort === undefined ? {} : { reasoningEffort: parsed.reasoningEffort }),
            }
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          // 运行中允许切换：语义是下一次请求生效，正在执行的请求不受影响。
          try {
            json(response, 200, { selection: await harness.selectModel(next) })
          } catch (error) {
            json(response, 500, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/turns') {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          json(response, 200, { turns: projectTurns(harness.record.events()) })
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/status' && options.status !== undefined) {
          json(response, 200, options.status())
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/models' && options.models !== undefined) {
          json(response, 200, options.models())
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/usage' && options.usage !== undefined) {
          json(response, 200, options.usage())
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/history' && options.history !== undefined) {
          json(response, 200, { turns: options.history() })
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/tree' && options.tree !== undefined) {
          try {
            json(response, 200, await options.tree(url.searchParams.get('path') ?? ''))
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/file' && options.file !== undefined) {
          try {
            json(response, 200, await options.file(url.searchParams.get('path') ?? ''))
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/sessions' && options.listSessions !== undefined) {
          json(response, 200, { sessions: await options.listSessions() })
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/modes' && options.listModes !== undefined) {
          json(response, 200, { modes: await options.listModes() })
          return
        }
        if (request.method === 'GET' && url.pathname.startsWith('/api/modes/') && options.readMode !== undefined) {
          const name = decodeURIComponent(url.pathname.slice('/api/modes/'.length))
          const mode = await options.readMode(name)
          if (mode === undefined) {
            json(response, 404, { error: 'mode not found' })
            return
          }
          json(response, 200, mode)
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/modes/validate' && options.validateMode !== undefined) {
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { name?: unknown; content?: unknown }
            if (typeof parsed.name !== 'string' || typeof parsed.content !== 'string') {
              json(response, 400, { ok: false, error: 'name and content must be strings' })
              return
            }
            json(response, 200, { ok: true, mode: options.validateMode(parsed.name, parsed.content) })
          } catch (error) {
            json(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/modes' && options.saveMode !== undefined) {
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { name?: unknown; content?: unknown }
            if (typeof parsed.name !== 'string' || typeof parsed.content !== 'string') {
              json(response, 400, { error: 'name and content must be strings' })
              return
            }
            json(response, 200, { mode: await options.saveMode(parsed.name, parsed.content) })
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'DELETE' && url.pathname.startsWith('/api/modes/') && options.deleteMode !== undefined) {
          const name = decodeURIComponent(url.pathname.slice('/api/modes/'.length))
          json(response, 200, { deleted: await options.deleteMode(name) })
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/subagents/mode' && options.childMode !== undefined) {
          json(response, 200, await options.childMode())
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/subagents/mode' && options.setChildMode !== undefined) {
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { preset?: unknown }
            if (parsed.preset !== undefined && (typeof parsed.preset !== 'string' || parsed.preset.length === 0)) {
              json(response, 400, { error: 'preset must be a non-empty string or omitted' })
              return
            }
            await options.setChildMode(parsed.preset)
            json(response, 200, { ok: true })
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/subagents' && options.listSubagents !== undefined) {
          json(response, 200, { subagents: options.listSubagents() })
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/subagents/stop' && options.stopSubagent !== undefined) {
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { childId?: unknown }
            if (typeof parsed.childId !== 'string' || parsed.childId.length === 0) {
              json(response, 400, { error: 'childId must be a non-empty string' })
              return
            }
            json(response, 200, { stopped: await options.stopSubagent(parsed.childId) })
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/plugins' && options.listPlugins !== undefined) {
          json(response, 200, { plugins: options.listPlugins() })
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/plugins/reload' && options.reloadPlugin !== undefined) {
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { name?: unknown }
            if (typeof parsed.name !== 'string' || parsed.name.length === 0) {
              json(response, 400, { error: 'name must be a non-empty string' })
              return
            }
            json(response, 200, { plugin: await options.reloadPlugin(parsed.name) })
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/plugins/disable' && options.disablePlugin !== undefined) {
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { name?: unknown }
            if (typeof parsed.name !== 'string' || parsed.name.length === 0) {
              json(response, 400, { error: 'name must be a non-empty string' })
              return
            }
            json(response, 200, { plugin: await options.disablePlugin(parsed.name) })
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/plugins/enable' && options.enablePlugin !== undefined) {
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { name?: unknown }
            if (typeof parsed.name !== 'string' || parsed.name.length === 0) {
              json(response, 400, { error: 'name must be a non-empty string' })
              return
            }
            json(response, 200, { plugin: await options.enablePlugin(parsed.name) })
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/session' && options.switchSession !== undefined) {
          if (busySessions.has(getHarness().sessionId)) {
            json(response, 409, { error: 'agent is busy' })
            return
          }
          let sessionId: string | undefined
          let preset: string | undefined
          try {
            const text = (await bodyOf(request, maxBodyBytes)).trim()
            if (text.length > 0) {
              const parsed = JSON.parse(text) as { sessionId?: unknown; preset?: unknown }
              if (parsed.sessionId !== undefined && typeof parsed.sessionId !== 'string') {
                json(response, 400, { error: 'sessionId must be a string' })
                return
              }
              if (parsed.preset !== undefined && typeof parsed.preset !== 'string') {
                json(response, 400, { error: 'preset must be a string' })
                return
              }
              sessionId = parsed.sessionId as string | undefined
              preset = parsed.preset as string | undefined
            }
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          json(response, 200, await options.switchSession({
            ...(sessionId === undefined ? {} : { sessionId }),
            ...(preset === undefined ? {} : { preset }),
          }))
          return
        }
        if (request.method === 'GET' && url.pathname === '/api/health') {
          json(response, 200, { ok: true })
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/approval' && options.approvalBroker !== undefined) {
          try {
            const parsed = JSON.parse(await bodyOf(request, maxBodyBytes)) as { id?: unknown; allow?: unknown }
            if (typeof parsed.id !== 'string' || typeof parsed.allow !== 'boolean') {
              json(response, 400, { error: 'id must be a string and allow must be a boolean' })
              return
            }
            // 会话绑定：挂起项标了会话时，回应必须带同一会话（header 或 query）。
            json(response, 200, {
              resolved: options.approvalBroker.resolve(parsed.id, parsed.allow, requestedSession(request, url)),
            })
          } catch (error) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/attachments') {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          await uploadAttachment(request, response, harness)
          return
        }
        if (request.method === 'GET' && url.pathname.startsWith('/api/attachments/')) {
          const harness = harnessForRequest(request, url)
          if (harness === undefined) {
            json(response, 404, { error: 'session not open' })
            return
          }
          await readAttachment(response, url, harness)
          return
        }
        if (request.method === 'POST' && url.pathname === '/api/chat') {
          await chat(request, response, url)
          return
        }
        json(response, 404, { error: 'not found' })
      } catch (error) {
        if (!response.headersSent) {
          json(response, 500, { error: error instanceof Error ? error.message : String(error) })
        } else {
          response.end()
        }
      }
    },
  }
}
