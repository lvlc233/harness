/**
 * 模型请求的唯一构造点：把一个 agent 绑定的一步材料（record 派生历史、压缩、
 * context 组装、system prompt、生成参数）收敛成一次 `ChatRequest`，并把它压成
 * 同一步的 `request/header` 与 `request/snapshot`。
 *
 * step 循环只调用这里，不再自己拼 system / messages / header。llm 层保持纯粹：
 * 它只收 `ChatRequest`，不知道 session 的存在；把「模型这一步看到什么」写进
 * record、并保证日志能重建它，是本模块的职责。
 *
 * 快照只记 **record 派生不出来的输入**：system 文本、本步注入、压缩器输出、
 * 工具声明与 context 组装结果。历史消息每步都从 record 重新派生，不进快照，
 * 所以多步轮的日志不会把整段历史复制一遍。生成参数只留在 `request/header`，
 * 回放时把「按 record 派生的历史 + 快照输入 + header 参数」拼回一次请求。
 *
 * @module @new-harness/loop/request
 */

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import type { Context } from 'cordis'
import type { AgentId } from '@new-harness/agent'
import type { ImageAttachmentRef } from '@new-harness/attachment'
import type { ResolvedSection } from '@new-harness/context'
import type {
  AssistantToolCall,
  CallId,
  Message,
  MessageBlock,
  Record as RecordLog,
  RecordEvent,
} from '@new-harness/record'
import type { ChatRequest, ContentBlock, ImageBlock, LlmMessage, ToolSchema } from '@new-harness/llm'
import type { LoopBinding } from './types.ts'

/** `buildRequest()` 的入参：这一步的全部材料来源。 */
export interface BuildRequestInput {
  /** 提供 `context`、`llm` 与 `tools` 服务的 context。 */
  readonly ctx: Context
  /** 正在构造请求的 agent；透传给 context 组装。 */
  readonly agentId: AgentId
  /** 历史与请求头的归属 record。 */
  readonly record: RecordLog
  /** 本 agent 的 loop 绑定：route、controls、compact、toolFilter、systemPrompt。 */
  readonly binding: LoopBinding
  /** 本轮要注入的文本，按取出顺序。 */
  readonly injected: readonly string[]
  /** 当步的工具 scope keys，由调用方从 agent 的 scope 链算出。 */
  readonly scopeKeys: readonly string[]
  /** 当步的取消信号；同时交给 `prepareCall()`，能力查询也能被取消。 */
  readonly signal: AbortSignal
}

/**
 * 一步请求里生效的生成参数；未生效的字段整项省略。
 *
 * 取值每步由 `ctx.llm.prepareCall()` 重算，所以 header 记的是这一步真正生效的
 * 值，而不是 binding 里的显式值。快照不重复它，回放时从 header 取。
 */
export interface RequestGeneration {
  /** 生效的推理力度。 */
  readonly reasoningEffort?: string
  /** 生效的输出 token 上限。 */
  readonly maxTokens?: number
  /** 生效的采样温度。 */
  readonly temperature?: number
  /** 生效的停止序列。 */
  readonly stop?: readonly string[]
}

/**
 * 一步请求的 system 材料来源：组装出的 section 与本次生效的变量。
 *
 * 这一层能直接从 `ctx.context.assemble()` 的产物拿到，所以一并记进快照：只看
 * 最终 system 文本无法分辨是哪个 section 贡献了哪一段。
 */
export interface RequestContextSnapshot {
  /** 按 order/name 排好序、已插值的 section。 */
  readonly sections: readonly ResolvedSection[]
  /** 本次生效的变量：注册表与组装入参合并后的结果。 */
  readonly variables: Readonly<Record<string, string>>
}

/**
 * 一步请求里 record 派生不出来的输入。
 *
 * 这些是「模型看到的东西」中唯一无法从历史事件推回的部分：system 由 context
 * 注册表在当步拼出，注入与压缩是 loop 当步的选择，工具声明来自注册表快照，
 * 而历史消息本身每步都由 record 重新派生。合起来它就是重放一步请求所需的
 * 全部增量；生成参数与路由在 `request/header` 里记一份。
 */
export interface RequestSnapshot {
  /** 最终 system 文本：`assembly.system` 与 `binding.systemPrompt` 拼好的结果。 */
  readonly system: string
  /** 本步注入的文本，按 `host.takeInjected()` 给出的顺序；没有注入时为空数组。 */
  readonly injected: readonly string[]
  /** 压缩器交出的历史；没有配置 `binding.compact` 时省略。 */
  readonly compacted?: readonly LlmMessage[]
  /** 本步声明的工具 schema，按 schema 顺序；没有工具时为空数组。 */
  readonly tools: readonly ToolSchema[]
  /** 组装出的 section 与变量。 */
  readonly context: RequestContextSnapshot
}

/** 一步的构造结果：要发出去的请求，以及它的 system 文本与可重建快照。 */
export interface BuiltRequest {
  /** 可直接交给 `ctx.llm.stream()` 的请求。 */
  readonly request: ChatRequest
  /** 已拼好的 system 文本；为空表示请求不带 system 消息。 */
  readonly system: string
  /** 这一步请求里 record 派生不出来的输入，与 `request` 同源压出。 */
  readonly snapshot: RequestSnapshot
  /** {@link snapshot} 的 canonical sha1；写进 `request/snapshot` 事件。 */
  readonly snapshotHash: string
}

/**
 * 一步的 `request/header` 负载：这一步真正生效的路由、生成参数与工具名。
 *
 * `step` / `provider` / `model` / `tools` 与 record 的 event 形状一致；生成参数
 * 在这些字段缺席时整项省略，与本包 README 记录的形状一致。回放重建请求时，
 * `provider` / `model` 与生成参数都从这里取。
 */
export interface RequestHeader {
  /** 这一步在当轮里的序号，从 1 开始。 */
  readonly step: number
  /** 实际调用的 provider。 */
  readonly provider: string
  /** 实际调用的模型。 */
  readonly model: string
  /** 生效的推理力度。 */
  readonly reasoningEffort?: string
  /** 生效的输出 token 上限。 */
  readonly maxTokens?: number
  /** 生效的采样温度。 */
  readonly temperature?: number
  /** 生效的停止序列。 */
  readonly stop?: readonly string[]
  /** 当步请求里声明的工具名，按 schema 顺序；没有工具时省略。 */
  readonly tools?: readonly string[]
}

/**
 * `request/snapshot` 的负载：这一步请求的 hash，以及内容（与上一条相同时省略）。
 *
 * 去重的粒度是「这条 record 里上一条 `request/snapshot`」：hash 相同就只写
 * hash，重放时沿用上一条的 `snapshot`。hash 只覆盖 record 派生不出来的输入，
 * 所以历史增长本身不会让 hash 变。
 */
export interface RequestSnapshotEvent {
  /** 这一步在当轮里的序号，从 1 开始。 */
  readonly step: number
  /** {@link snapshot} 的 canonical sha1；省略内容时它仍然每步都写。 */
  readonly hash: string
  /** 快照内容；与上一条快照 hash 相同时省略。 */
  readonly snapshot?: RequestSnapshot
}

/** 重放出来的一步：步号、日志里记的 hash、解析出的快照与重建出的请求。 */
export interface ReplayedRequest {
  /** 这一步在当轮里的序号，从 1 开始。 */
  readonly step: number
  /** 日志里这一步记的 hash。 */
  readonly hash: string
  /** 解析出的快照：本条写了内容就用本条，否则沿用上一条。 */
  readonly snapshot: RequestSnapshot
  /** 用截至这一步的 record 事件与快照输入重建出的请求。 */
  readonly request: ChatRequest
}

declare module '@new-harness/record/types' {
  interface RecordEventMap {
    /** 一步请求里 record 派生不出来的输入；与上一条 hash 相同时只写 hash。 */
    'request/snapshot': RequestSnapshotEvent
  }
}

/** 生成参数的来源形状：`ChatRequest`、`prepareCall()` 产物与 `RequestHeader` 都有这四个字段。 */
type GenerationSource = Pick<ChatRequest, 'reasoningEffort' | 'maxTokens' | 'temperature' | 'stop'>

/**
 * 把 record 派生出来的消息翻译成 llm 的消息形状。
 *
 * user 消息带内容块（目前只可能是图片）时正文改用块数组，其余消息仍用字符串，
 * 适配器因此保持纯文本请求原来的 wire 形状。record 的图片块只带附件引用，
 * 解析成内联字节发生在 `buildRequest()` 的请求组装阶段，不在这一步。
 * @param message - record 派生的模型消息。
 * @returns 同角色的 llm 消息；tool 结果带上它应答的调用 id，assistant 带回 tool calls。
 */
function toLlmMessage(message: Message): LlmMessage {
  if (message.role === 'tool') {
    return { role: 'tool', content: message.content, toolCallId: message.callId }
  }
  if (message.role === 'assistant' && message.toolCalls !== undefined) {
    return {
      role: 'assistant',
      content: message.content,
      toolCalls: message.toolCalls.map((call) => ({
        callId: call.callId,
        name: call.name,
        arguments: call.arguments,
      })),
    }
  }
  if (message.role === 'user' && message.blocks !== undefined && message.blocks.length > 0) {
    return {
      role: 'user',
      content: message.blocks.map((block): ContentBlock => {
        if (block.type === 'text') return { type: 'text', text: block.text }
        // 新日志只会有引用；旧日志里的内联块原样透传，不需要附件服务。
        if ('attachment' in block) return { type: 'image', attachment: block.attachment }
        return { type: 'image', mediaType: block.mediaType, data: block.data }
      }),
    }
  }
  return { role: message.role, content: message.content }
}

/** 一块不带内联字节、需要附件服务解析的图片。 */
type AttachmentImage = Extract<ImageBlock, { attachment: ImageAttachmentRef }>

/** 一块不带内联字节、需要附件服务解析的图片。 */
function isAttachmentImage(block: ContentBlock): block is AttachmentImage {
  return block.type === 'image' && !('data' in block)
}

/**
 * 每请求图片总预算的缺省值：8 MiB，按图片解码后的字节计。
 *
 * 一次请求里解析出的图片字节总和超过它时，`buildRequest()` 从最后一张开始
 * 换成占位文本，直到总和回到预算内；`LoopBinding.imageBytesBudget` 可以按
 * 绑定覆盖它。预算只约束发出去的请求，record 与 `request/snapshot` 仍只有引用。
 */
export const DEFAULT_IMAGE_REQUEST_BYTES_BUDGET = 8 * 1024 * 1024

/**
 * 被预算省略的图片在请求里留下的占位文本。
 *
 * 形状固定为 `[image omitted: <name 或 id>, <size> bytes, budget <budget>]`：
 * 名字优先用附件的展示名，没有就用引用 id；`size` 是引用记录的解码后字节数。
 * 占位只出现在发出去的请求里，不写进 record 或快照。
 * @param ref - 被省略的图片引用。
 * @param budget - 这一步生效的每请求图片总预算。
 * @returns 交给模型的占位文本。
 */
function imageOmittedText(ref: ImageAttachmentRef, budget: number): string {
  return `[image omitted: ${ref.name ?? ref.id}, ${ref.size} bytes, budget ${budget}]`
}

/** 一张已解析、可以直接交给适配器的内联图片。 */
interface ResolvedImage {
  /** 图片 MIME 类型。 */
  readonly mediaType: string
  /** 标准 base64 字节；不带 `data:` 前缀。 */
  readonly data: string
}

/**
 * 把消息里的附件引用解析成内联字节，并按每请求图片预算省略超出的图片。
 *
 * 读字节是增量的：按消息顺序一张张读，累计解码后字节一旦超过 `budget` 就停，
 * 后面的引用连字节都不读。超预算时保留最靠前的若干张（使前缀总字节不超过
 * 预算的最大前缀），从最后一张开始把其余换成 {@link imageOmittedText} 的占位
 * 文本，所以只省略必要的张数、且省略的总是最后几张。
 *
 * 没有任何图片引用时原样返回，不碰 `ctx.attachments`；有引用但服务未挂载时
 * 显式报错，不静默跳过图片。解析与占位只用于这一步发出去的请求，不进快照。
 * @param ctx - 提供 `attachments` 服务的 context。
 * @param messages - 已组装、尚未发给适配器的消息。
 * @param budget - 每请求图片总预算，按解码后的字节计。
 * @returns 图片块都已内联或换成占位文本的消息数组。
 */
async function resolveAttachmentImages(
  ctx: Context,
  messages: readonly LlmMessage[],
  budget: number,
): Promise<readonly LlmMessage[]> {
  const refs: ImageAttachmentRef[] = []
  for (const message of messages) {
    if (typeof message.content === 'string') continue
    for (const block of message.content) {
      if (isAttachmentImage(block)) refs.push(block.attachment)
    }
  }
  if (refs.length === 0) return messages

  const attachments = ctx.get('attachments')
  if (attachments === undefined) {
    throw new Error(
      `image attachment "${refs[0].id}" cannot be resolved: no attachment service is mounted `
        + '(ctx.attachments); mount an attachment provider such as @new-harness/attachment-local',
    )
  }

  // 增量解析：累计字节超预算就停，后面的图片不再读。解析结果按出现顺序排列。
  const images: ResolvedImage[] = []
  const sizes: number[] = []
  let totalBytes = 0
  for (const ref of refs) {
    const stored = await attachments.read(ref)
    images.push({ mediaType: stored.mediaType, data: stored.data })
    const size = Buffer.byteLength(stored.data, 'base64')
    sizes.push(size)
    totalBytes += size
    if (totalBytes > budget) break
  }
  // 超预算时求最大可保留前缀；因为读停在第一次超额处，这个前缀一定在已读
  // 范围内，未读的图片只会落在被省略的尾部。
  let kept = images.length
  if (totalBytes > budget) {
    kept = 0
    let keptBytes = 0
    for (const size of sizes) {
      if (keptBytes + size > budget) break
      keptBytes += size
      kept += 1
    }
  }

  const resolved: LlmMessage[] = []
  let ordinal = 0
  for (const message of messages) {
    if (typeof message.content === 'string') {
      resolved.push(message)
      continue
    }
    const blocks: ContentBlock[] = []
    for (const block of message.content) {
      if (!isAttachmentImage(block)) {
        blocks.push(block)
        continue
      }
      const index = ordinal
      ordinal += 1
      const image = images[index]
      if (index < kept && image !== undefined) {
        blocks.push({ type: 'image', mediaType: image.mediaType, data: image.data })
      } else {
        blocks.push({ type: 'text', text: imageOmittedText(block.attachment, budget) })
      }
    }
    resolved.push({ ...message, content: blocks })
  }
  return resolved
}

/**
 * 把一条 record 事件投影成模型消息。
 *
 * 规则与 record 的内置投影一致（`user/message`、`assistant/message`、
 * `tool/result` 三类进历史，其余不进）。回放只拿得到事件切片、拿不到 store 的
 * projection 表，所以自注册的 projection 在回放里不生效——见 README 的已知限制。
 * @param event - 一条已提交的 record 事件。
 * @returns 对应的模型消息；不进历史的事件为 undefined。
 */
function builtinMessageOf(event: RecordEvent): Message | undefined {
  switch (event.type) {
    case 'user/message': {
      const data = event.data as { content: string; blocks?: readonly MessageBlock[] }
      return {
        role: 'user',
        content: String(data.content),
        ...(data.blocks === undefined ? {} : { blocks: data.blocks }),
      }
    }
    case 'assistant/message': {
      const data = event.data as { content: string; toolCalls?: readonly AssistantToolCall[] }
      const message = { role: 'assistant' as const, content: String(data.content) }
      return data.toolCalls === undefined ? message : { ...message, toolCalls: data.toolCalls }
    }
    case 'tool/result': {
      const data = event.data as { callId: CallId; content: string; isError?: boolean }
      return {
        role: 'tool',
        callId: data.callId,
        content: String(data.content),
        ...(data.isError === true ? { isError: true } : {}),
      }
    }
    default:
      return undefined
  }
}

/**
 * 把快照序列化成键排序的规范文本。
 *
 * 同一内容（与键的插入顺序无关）得到同一文本，这是快照 hash 只依赖内容的前提。
 * 值域限定为无损 JSON：`undefined`、非有限数等会让 hash 与 record 里存下的副本
 * 对不上，因此直接报错，而不是静默跳过。
 * @param value - 快照里的一个 JSON 值。
 * @returns 规范文本。
 */
function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value)
    case 'number':
      if (!Number.isFinite(value)) {
        throw new Error('request snapshot cannot hash a non-finite number')
      }
      return JSON.stringify(value)
    case 'object':
      break
    default:
      throw new Error(`request snapshot cannot hash a ${typeof value} value`)
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.some(([, entry]) => entry === undefined)) {
    throw new Error('request snapshot cannot hash an undefined value')
  }
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `{${entries
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(',')}}`
}

/**
 * 计算一步快照的 canonical sha1。
 * @param snapshot - `buildRequest()` 产出的快照，或从日志里解析出的快照。
 * @returns 40 位十六进制 sha1；与键的插入顺序无关。
 */
export function requestSnapshotHash(snapshot: RequestSnapshot): string {
  return createHash('sha1').update(canonicalJson(snapshot), 'utf8').digest('hex')
}

/**
 * 从构造好的请求压出生效的生成参数；写请求时与快照、header 共用这一处。
 * @param request - 这一步要发出去的请求，或 `prepareCall()` 的产物、`RequestHeader`。
 * @returns 只含已生效字段的生成参数；全未生效时是空对象。
 */
function generationOf(request: GenerationSource): RequestGeneration {
  return {
    ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
    ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(request.stop === undefined ? {} : { stop: request.stop }),
  }
}

/**
 * 构造一步要发出去的模型请求。
 *
 * 顺序固定：`deriveMessages()` → 可选压缩 → `context.assemble()`（含注入与
 * 工具 schema）→ `prepareCall()` 合并生成参数 → 拼 system 首条消息。任何一步
 * 抛出都不写 `request/header` / `request/snapshot`，让这一轮以失败收场。
 * @param input - 这一步的材料来源。
 * @returns 请求本体、它的 system 文本，以及从同一份请求压出的快照与 hash。
 */
export async function buildRequest(input: BuildRequestInput): Promise<BuiltRequest> {
  const derived = input.record.deriveMessages().map(toLlmMessage)
  const compacted = input.binding.compact === undefined
    ? undefined
    : await input.binding.compact(derived)
  const assembly = input.ctx.context.assemble({
    agentId: input.agentId,
    recordId: input.record.id,
    messages: compacted ?? derived,
    injected: input.injected,
    tools: input.ctx.tools.schemas(input.binding.toolFilter, input.scopeKeys),
  })
  // 生成参数每步重算：显式 controls 先于 provider 配置默认值，再落到模型上限；
  // 模型声明的 maxOutputTokens 会在这里物化成 maxTokens。`stop` 只有显式
  // controls 一层。
  const prepared = await input.ctx.llm.prepareCall(
    input.binding.route,
    input.binding.controls,
    input.signal,
  )
  const system = [assembly.system, input.binding.systemPrompt ?? '']
    .filter((part) => part.length > 0)
    .join('\n\n')
  // 附件引用在 context 组装之后、交给适配器之前解析：压缩与快照都只看到引用，
  // 内联字节不会写进日志；没有图片引用时这一步不碰 ctx.attachments。解析时按
  // 每请求图片预算从最后一张开始省略超出的图片，占位只出现在发出去的请求里。
  const assembledMessages = await resolveAttachmentImages(
    input.ctx,
    assembly.messages,
    input.binding.imageBytesBudget ?? DEFAULT_IMAGE_REQUEST_BYTES_BUDGET,
  )
  const request: ChatRequest = {
    route: prepared.route,
    messages: system === ''
      ? assembledMessages
      : [{ role: 'system', content: system }, ...assembledMessages],
    // 工具面来自组装结果，而不是重新问注册表：deferred 工具的过滤与 context
    // 层贡献的 schema 都在 assembly.tools 里定型。没有工具时整项省略，与旧
    // 日志形状一致。
    tools: assembly.tools.length > 0 ? assembly.tools : undefined,
    ...generationOf(prepared),
  }
  // 快照只留 record 派生不出来的输入：历史消息由 record 每步重新派生，不重复
  // 存；system 文本与工具声明各取请求里的同一份事实，header 与快照不会各写
  // 一份而漂移。
  const snapshot: RequestSnapshot = {
    system,
    injected: [...input.injected],
    ...(compacted === undefined ? {} : { compacted }),
    tools: request.tools ?? [],
    context: { sections: assembly.sections, variables: assembly.variables },
  }
  return { request, system, snapshot, snapshotHash: requestSnapshotHash(snapshot) }
}

/**
 * 从构造好的请求压出这一步的 `request/header` 负载。
 *
 * 字段直接取自请求本体，header 与真正发出去的请求不会再各拼一份；未生效的
 * 字段整项省略。
 * @param request - `buildRequest()` 交出的请求。
 * @param step - 这一步在当轮里的序号，从 1 开始。
 * @returns 可交给 `record.append('request/header', …)` 的负载。
 */
export function requestHeader(request: ChatRequest, step: number): RequestHeader {
  return {
    step,
    provider: request.route.provider,
    model: request.route.model,
    ...generationOf(request),
    ...(request.tools === undefined || request.tools.length === 0
      ? {}
      : { tools: request.tools.map((tool) => tool.name) }),
  }
}

/**
 * 从 record 已提交的日志里找上一条 `request/snapshot` 的 hash。
 *
 * 从日志尾部往前找：快照事件只会在每一步写一条，通常上一两步就能命中；从日志
 * 读而不是在驱动里缓存，同一 record 被另一个 agent 续写时也不会误判。
 * @param record - 这一步要写入的 record。
 * @returns 上一条快照的 hash；日志里还没有快照时为 undefined。
 */
function lastSnapshotHash(record: RecordLog): string | undefined {
  for (let seq = record.seq - 1; seq >= 0; seq -= 1) {
    const event = record.eventAt(seq)
    if (event?.type !== 'request/snapshot') continue
    return (event.data as RequestSnapshotEvent).hash
  }
  return undefined
}

/**
 * 把一步的快照压成 `request/snapshot` 负载。
 *
 * 去重规则：hash 与上一条快照相同就省略 `snapshot`，只写 hash；`hash` 每步都写。
 * hash 只覆盖 record 派生不出来的输入，所以同一轮的后续步骤在 system、注入、
 * 压缩结果、工具声明与 context 都没变时不会重复存快照，历史增长不影响它。
 * @param record - 这一步要写入的 record，用来读上一条快照的 hash。
 * @param built - `buildRequest()` 的结果。
 * @param step - 这一步在当轮里的序号，从 1 开始。
 * @returns 可交给 `record.append('request/snapshot', …)` 的负载。
 */
export function requestSnapshotEvent(
  record: RecordLog,
  built: Pick<BuiltRequest, 'snapshot' | 'snapshotHash'>,
  step: number,
): RequestSnapshotEvent {
  return {
    step,
    hash: built.snapshotHash,
    ...(lastSnapshotHash(record) === built.snapshotHash ? {} : { snapshot: built.snapshot }),
  }
}

/**
 * 用一步之前的 record 事件与快照输入重建这一次请求。
 *
 * 历史按 record 的内置投影线性派生；压缩器交出的历史优先（它就是 loop 当时用
 * 的那份）。注入内容按 `ctx.context.assemble()` 的规则插在最后一条 user 消息
 * 之前——这里是同一套规则的纯函数版本，`assemble()` 改了插入策略就要跟着改。
 * @param header - 同一步的 `request/header`，提供路由与生效生成参数。
 * @param snapshot - 同一步的快照，提供 system、注入、压缩结果、工具与 context。
 * @param events - 这一步之前的 record 事件，按 seq 顺序。
 * @param end - 前缀终点（不含）；事件切片不复制数组。
 * @returns 重建出的请求。
 */
function rebuildRequest(
  header: RequestHeader,
  snapshot: RequestSnapshot,
  events: readonly RecordEvent[],
  end: number,
): ChatRequest {
  const derived: LlmMessage[] = []
  for (let index = 0; index < end; index += 1) {
    const message = builtinMessageOf(events[index]!)
    if (message !== undefined) derived.push(toLlmMessage(message))
  }
  const messages: LlmMessage[] = [...(snapshot.compacted ?? derived)]
  if (snapshot.injected.length > 0) {
    const injected: LlmMessage[] = snapshot.injected.map((content) => ({ role: 'user', content }))
    const last = messages[messages.length - 1]
    if (last?.role === 'user') messages.splice(messages.length - 1, 0, ...injected)
    else messages.push(...injected)
  }
  return {
    route: { provider: header.provider, model: header.model },
    messages: snapshot.system === ''
      ? messages
      : [{ role: 'system', content: snapshot.system }, ...messages],
    tools: snapshot.tools.length > 0 ? snapshot.tools : undefined,
    ...generationOf(header),
  }
}

/**
 * 从 record 事件里重建每一步的请求。
 *
 * 按事件顺序扫一遍：`request/snapshot` 写了内容的就用它，并核对它与 hash 一致；
 * 省略内容的沿用上一条快照，并核对 hash 与上一条相同；`request/header` 提供
 * 每一步的路由与生成参数。任一核对失败说明日志被改过或写入端与重放端不是同一
 * 套 canonical 规则，直接报错而不是给出可疑请求。
 * @param events - 一段 record 事件，按 seq 顺序；通常来自 `record.events()`。
 * @returns 每一步的步号、hash、快照与重建出的请求，顺序与日志一致。
 */
export function replayRequests(events: readonly RecordEvent[]): readonly ReplayedRequest[] {
  const replayed: ReplayedRequest[] = []
  let header: RequestHeader | undefined
  let previous: { readonly hash: string; readonly snapshot: RequestSnapshot } | undefined
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!
    if (event.type === 'request/header') {
      header = event.data as RequestHeader
      continue
    }
    if (event.type !== 'request/snapshot') continue
    const data = event.data as RequestSnapshotEvent
    let snapshot: RequestSnapshot
    if (data.snapshot === undefined) {
      if (previous === undefined) {
        throw new Error(
          `request/snapshot at seq ${event.seq} omits its snapshot but no earlier snapshot exists`,
        )
      }
      if (previous.hash !== data.hash) {
        throw new Error(
          `request/snapshot at seq ${event.seq} omits its snapshot but its hash ${data.hash} does not match the previous snapshot ${previous.hash}`,
        )
      }
      snapshot = previous.snapshot
    } else {
      const actual = requestSnapshotHash(data.snapshot)
      if (actual !== data.hash) {
        throw new Error(
          `request/snapshot at seq ${event.seq} hashes to ${actual} but the log says ${data.hash}`,
        )
      }
      snapshot = data.snapshot
      previous = { hash: data.hash, snapshot }
    }
    if (header === undefined || header.step !== data.step) {
      throw new Error(
        `request/snapshot at seq ${event.seq} has no matching request/header for step ${data.step}`,
      )
    }
    replayed.push({
      step: data.step,
      hash: data.hash,
      snapshot,
      request: rebuildRequest(header, snapshot, events, index),
    })
  }
  return replayed
}
