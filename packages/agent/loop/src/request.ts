/**
 * 模型请求的唯一构造点：把一个 agent 绑定的一步材料（record 派生历史、
 * context 组装、system prompt、生成参数）收敛成一次 `ChatRequest`，并把它压成
 * 同一步的 `request/header` 与 `request/snapshot`。
 *
 * step 循环只调用这里，不再自己拼 system / messages / header。llm 层保持纯粹：
 * 它只收 `ChatRequest`，不知道 session 的存在；把「模型这一步看到什么」写进
 * record、并保证日志能重建它，是本模块的职责。
 *
 * 快照只记 **record 派生不出来的输入**：system 文本、本步注入、图片保留张数
 * （预算判定的结果）、工具声明与 context 组装结果。历史消息每步都从 record
 * 重新派生，不进快照，所以多步轮的日志不会把整段历史复制一遍；压缩写入的替换
 * 事件也在 record 里，由同一个折叠参与派生。生成参数只留在 `request/header`，
 * 回放时把「按 record 派生的历史 + 快照输入 + header 参数」拼回一次请求。
 *
 * @module @new-harness/loop/request
 */

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import type { Context } from 'cordis'
import type { AgentId } from '@new-harness/agent'
import { estimateImageTokensFor } from '@new-harness/attachment'
import type { ImageAttachmentRef, StoredImage } from '@new-harness/attachment'
import { assistantMessage, filePlaceholderText, systemMessage, toolResultMessage, userMessage } from '@new-harness/llm'
import { estimateRequestTokens } from '@new-harness/llm-token-meter'
import type { TokenEstimate } from '@new-harness/llm-token-meter'
import type { ResolvedSection } from '@new-harness/context'
import type { Scope } from '@new-harness/scope'
import { deriveMessagesFromEvents } from '@new-harness/record'
import type {
  Message,
  MessageBlock,
  Record as RecordLog,
  RecordEvent,
} from '@new-harness/record'
import type {
  ChatRequest,
  ContentBlock,
  ImageBlock,
  LlmContent,
  LlmMessage,
  ResolvedChatRequest,
  ResolvedContentBlock,
  ResolvedLlmMessage,
  ToolSchema,
} from '@new-harness/llm'
import type { LoopBinding } from './types.ts'

/** `buildRequest()` 的入参：这一步的全部材料来源。 */
export interface BuildRequestInput {
  /** 提供 `context`、`llm` 与 `tools` 服务的 context。 */
  readonly ctx: Context
  /** 正在构造请求的 agent；透传给 context 组装。 */
  readonly agentId: AgentId
  /** 历史与请求头的归属 record。 */
  readonly record: RecordLog
  /** 本 agent 的 loop 绑定：route、controls、toolFilter、systemPrompt。 */
  readonly binding: LoopBinding
  /** 本轮要注入的文本，按取出顺序。 */
  readonly injected: readonly string[]
  /** 当步的工具解析域：装配层给的工具面按这个 Scope 的域链解析。 */
  readonly scope: Scope
  /** 当步的取消信号；同时交给 `prepareCall()`，能力查询也能被取消。 */
  readonly signal: AbortSignal
  /**
   * 当步是否声明工具面；缺省 true。
   *
   * `single` 组织传 false：请求里不声明任何工具 schema。context 组装若仍然从
   * 来源贡献工具，组装本身以失败关闭——模式承诺的工具面不能被旁路改掉。
   */
  readonly allowTools?: boolean
}

/**
 * 一步请求生成的生成参数（`prepareCall()` 的返回值）；未给出的字段整项省略。
 *
 * 这是本层与 llm 注册表合并后的**准备值**，不是 wire 请求体：适配器可能在
 * 发送时补 provider 缺省值（Anthropic 在 `maxTokens` 缺席时补 `max_tokens: 4096`）
 * 或丢掉 API 不接受的参数（开启 thinking 时 Anthropic 不接受 `temperature`）。
 * 快照不重复它，回放时从 header 取。
 */
export interface RequestGeneration {
  /** `prepareCall()` 给出的推理力度。 */
  readonly reasoningEffort?: string
  /** `prepareCall()` 给出的输出 token 上限。 */
  readonly maxTokens?: number
  /** `prepareCall()` 给出的采样温度。 */
  readonly temperature?: number
  /** `prepareCall()` 给出的停止序列。 */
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
 * 注册表在当步拼出，注入是 loop 当步的选择，工具声明来自注册表快照，而历史
 * 消息本身每步都由 record 重新派生（含压缩写入的替换事件）。合起来它就是重放
 * 一步请求所需的全部增量；生成参数与路由在 `request/header` 里记一份。
 */
export interface RequestSnapshot {
  /** 最终 system 文本：`assembly.system` 与 `binding.systemPrompt` 拼好的结果。 */
  readonly system: string
  /** 本步注入的文本，按 `host.takeInjected()` 给出的顺序；没有注入时为空数组。 */
  readonly injected: readonly string[]
  /**
   * 本步实际内联的 user 图片张数；没有 user 图片引用时省略。
   *
   * 预算判定依赖图片的真实字节（无尺寸图片按解码后字节累计），回放拿不到当时
   * 的读取顺序与字节数，所以把结果记下来：配合 header 里生效的两条预算，回放
   * 能重建同样的「前 N 张内联、其余占位」。值只在判定结果变化时改变。
   */
  readonly imageKept?: number
  /** 本步声明的工具 schema，按 schema 顺序；没有工具时为空数组。 */
  readonly tools: readonly ToolSchema[]
  /** 组装出的 section 与变量。 */
  readonly context: RequestContextSnapshot
}

/** 一步的构造结果：要发出去的请求，以及它的 system 文本与可重建快照。 */
export interface BuiltRequest {
  /** 可直接交给 `ctx.llm.streamResolved()` 的请求。 */
  readonly request: ResolvedChatRequest
  /** 已拼好的 system 文本；为空表示请求不带 system 消息。 */
  readonly system: string
  /** 这一步请求里 record 派生不出来的输入，与 `request` 同源压出。 */
  readonly snapshot: RequestSnapshot
  /** {@link snapshot} 的 canonical sha1；写进 `request/snapshot` 事件。 */
  readonly snapshotHash: string
  /**
   * 本步实际内联图片的估算 token 和，按 `route.provider` 的口径计。
   *
   * 只统计真正进入请求的图片：被预算省略的、没有尺寸因而估算不出的都不计入；
   * 一张可估算的都没有时整项省略。这是预算用的估算，不是 provider 回执的精确计费。
   */
  readonly imageTokens?: number
  /**
   * 本步生效的 user 图片预算；没有 user 图片引用时省略。
   *
   * 预算来自 `LoopBinding.imageTokenBudget` / `imageBytesBudget` 或两者的缺省；
   * 写进 header，回放才能用同一套预算重建占位文本。
   */
  readonly imageBudget?: ImageRequestBudgets
  /**
   * `prepareCall()` 解析出的模型上下文窗口；模型能力没有声明时省略。
   *
   * 只作为 header 里输入估算的分母，不参与请求构造，也不影响替换事件与图片预算。
   */
  readonly contextWindow?: number
}

/**
 * 一步的 `request/header` 负载：这一步的路由、`prepareCall()` 准备值、工具名与
 * 输入 token 估算。
 *
 * 字段是**准备值**，不是 wire 请求体：适配器发送时可能补 provider 缺省值或丢弃
 * 不兼容参数（见 {@link RequestGeneration}）。`step` / `provider` / `model` /
 * `tools` 与 record 的 event 形状一致；生成参数在这些字段缺席时整项省略，与本包
 * README 记录的形状一致。回放重建请求时，`provider` / `model` 与生成参数都从
 * 这里取。`estimatedInputTokens` / `estimate` / `contextWindow` 只描述这一步的
 * 输入压力，不被 `replayRequests()` 使用：估算不改变请求内容。
 */
export interface RequestHeader {
  /** 这一步在当轮里的序号，从 1 开始。 */
  readonly step: number
  /** 实际调用的 provider。 */
  readonly provider: string
  /** 实际调用的模型。 */
  readonly model: string
  /** `prepareCall()` 给出的推理力度。 */
  readonly reasoningEffort?: string
  /** `prepareCall()` 给出的输出 token 上限。 */
  readonly maxTokens?: number
  /** `prepareCall()` 给出的采样温度。 */
  readonly temperature?: number
  /** `prepareCall()` 给出的停止序列。 */
  readonly stop?: readonly string[]
  /**
   * 本步实际内联图片的估算 token 和；没有可估算的图片时省略。
   *
   * 按 route 的 provider 口径估算，是本地预算用的启发式，不是 provider 回执
   * 的精确计费。
   */
  readonly imageTokens?: number
  /**
   * 本步生效的 user 图片 token 预算；没有 user 图片引用时省略。
   *
   * 回放用它和 {@link imageBytesBudget} 重新生成被省略图片的占位文本。
   */
  readonly imageTokenBudget?: number
  /**
   * 本步生效的 user 图片字节预算；没有 user 图片引用时省略。
   *
   * 只约束没有尺寸的图片；与 {@link imageTokenBudget} 相互独立。
   */
  readonly imageBytesBudget?: number
  /** 当步请求里声明的工具名，按 schema 顺序；没有工具时省略。 */
  readonly tools?: readonly string[]
  /**
   * 本步请求的输入 token 估算总量。
   *
   * 与 {@link estimate.total} 同值；每步都写，它是「上下文还剩多少」的分子。
   * 本地启发式，不是 provider 回执的精确计费。
   */
  readonly estimatedInputTokens: number
  /**
   * 估算所用的上下文窗口：`prepareCall()` 解析出的模型能力里的 `contextWindow`。
   *
   * 模型能力没有声明窗口时省略——不编分母。
   */
  readonly contextWindow?: number
  /** 估算构成：文本、文件占位、工具声明、图片四类分项与总量。 */
  readonly estimate: TokenEstimate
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
 * 把一个 record 内容块翻译成 llm 的内容块。
 *
 * 日志里只有文本、推理、图片引用与文件引用四种形状，没有内联 base64；图片字节由
 * `resolveAttachmentImages()` 在组请求时解析。文件块在这一步仍然只带引用，
 * 换成文本占位是 `buildRequest()` 的事。
 * @param block - record 派生消息里的内容块。
 * @returns llm 的内容块。
 */
function toLlmBlock(block: MessageBlock): ContentBlock {
  if (block.type === 'text') return { type: 'text', text: block.text }
  if (block.type === 'reasoning') {
    return {
      type: 'reasoning',
      text: block.text,
      ...(block.signature === undefined ? {} : { signature: block.signature }),
    }
  }
  if (block.type === 'file') return { type: 'file', attachment: block.attachment }
  return { type: 'image', attachment: block.attachment }
}

/**
 * 取一条 record 派生消息的正文：有块时翻成块数组，纯文本时保持字符串。
 *
 * 纯文本消息仍写成字符串，适配器因此保持原来的 wire 形状；带块的消息走块数组。
 * 「哪种角色能带图」不在这里判断：user 的图片由 {@link resolveAttachmentImages}
 * 解析成内联字节，tool/assistant 的图片由适配器映射成确定性文本占位。
 * @param message - record 派生的模型消息。
 * @returns 字符串或内容块数组。
 */
function contentOf(message: Message): LlmContent {
  if (message.blocks === undefined || message.blocks.length === 0) return message.content
  return message.blocks.map(toLlmBlock)
}

/**
 * 把 record 派生出来的消息翻译成 llm 的消息形状。
 *
 * 带内容块（目前只可能是图片）时正文改用块数组，其余消息仍用字符串，适配器
 * 因此保持纯文本请求原来的 wire 形状。record 的图片块只带附件引用，解析成
 * 内联字节发生在 `buildRequest()` 的请求组装阶段，不在这一步。构造出来的消息
 * 已冻结；可选字段（toolCalls）缺省时不出现，与旧的对象字面量逐字一致。
 *
 * 导出给压缩服务：摘要请求的输入就是同一份 record 派生历史，渲染规则必须只有
 * 这一个实现入口。
 * @param message - record 派生的模型消息。
 * @returns 同角色的 llm 消息；tool 结果带上它应答的调用 id，assistant 带回 tool calls。
 */
export function toLlmMessage(message: Message): LlmMessage {
  if (message.role === 'tool') {
    return toolResultMessage(message.callId, contentOf(message))
  }
  if (message.role === 'assistant') {
    return assistantMessage(
      contentOf(message),
      message.toolCalls === undefined
        ? undefined
        : {
          toolCalls: message.toolCalls.map((call) => ({
            callId: call.callId,
            name: call.name,
            arguments: call.arguments,
          })),
        },
    )
  }
  return userMessage(contentOf(message))
}

/** 一块不带内联字节、需要附件服务解析的图片。 */
type AttachmentImage = Extract<ImageBlock, { attachment: ImageAttachmentRef }>

/** 一块不带内联字节、需要附件服务解析的图片。 */
function isAttachmentImage(block: ContentBlock): block is AttachmentImage {
  return block.type === 'image' && !('data' in block)
}

/**
 * 每请求图片 token 预算的缺省值：4096，按 `estimateImageTokensFor()` 的估算计。
 *
 * 有尺寸的图片（写入时从文件头解析出了宽高）按 route 的 provider 口径累计，
 * 超过预算时 `buildRequest()` 从最后一张开始换成占位文本；
 * `LoopBinding.imageTokenBudget` 可以按绑定覆盖它。
 */
export const DEFAULT_IMAGE_REQUEST_TOKENS_BUDGET = 4_096

/**
 * 每请求图片字节预算的缺省值：8 MiB，按图片解码后的字节计。
 *
 * 这是**没有尺寸**的图片的兜底：旧日志里的引用或文件头解析失败时估算不出
 * token，就按字节累计。两套预算互相独立——有尺寸的图片只消耗 token 预算，
 * 没有尺寸的图片只消耗字节预算；命中任一预算都从最后一张开始省略。预算只
 * 约束发出去的请求，record 与 `request/snapshot` 仍只有引用。
 */
export const DEFAULT_IMAGE_REQUEST_BYTES_BUDGET = 8 * 1024 * 1024

/** DSH 同款图片准入上限：单条消息张数、整批字节、单图字节。 */
const MAX_IMAGES_PER_MESSAGE = 20
const MAX_MESSAGE_IMAGE_BYTES = 200 * 1024 * 1024
const MAX_IMAGE_BYTES = 50 * 1024 * 1024

/**
 * 检查一组 user 图片是否超过准入上限；超限显式失败，不静默省略。
 * @param attachments - 附件服务。
 * @param slots - 本步出现的图片引用。
 */
async function assertImageAdmission(
  attachments: { read(ref: ImageAttachmentRef): Promise<StoredImage> },
  slots: readonly ImageSlot[],
): Promise<void> {
  void attachments
  if (slots.length > MAX_IMAGES_PER_MESSAGE) {
    throw new Error(`TOO_MANY_IMAGES: ${slots.length} images exceed the limit of ${MAX_IMAGES_PER_MESSAGE}`)
  }
  let total = 0
  for (const slot of slots) {
    // 引用自带 size 时可以直接判；没有 size 的图片留到真正读取时再判，
    // 避免为了预算检查把本来会被省略的图片读进来。
    const size = (slot.ref as { size?: number }).size
    if (typeof size !== 'number') continue
    if (size > MAX_IMAGE_BYTES) {
      throw new Error(`IMAGE_TOO_LARGE: image "${slot.ref.id}" is ${size} bytes; limit is ${MAX_IMAGE_BYTES}`)
    }
    total += size
    if (total > MAX_MESSAGE_IMAGE_BYTES) {
      throw new Error(`IMAGES_TOO_LARGE: aggregate image bytes exceed the limit of ${MAX_MESSAGE_IMAGE_BYTES}`)
    }
  }
}


/** 一步请求生效的两条图片预算；见两个 `DEFAULT_IMAGE_REQUEST_*_BUDGET`。 */
export interface ImageRequestBudgets {
  /** 视觉 token 预算；有尺寸的图片按估算累计。 */
  readonly tokens: number
  /** 字节预算；没有尺寸的图片按解码后字节累计。 */
  readonly bytes: number
}

/**
 * 被预算省略的图片在请求里留下的占位文本。
 *
 * 有尺寸时形状是 `[image omitted: <name 或 id>, ~<tokens> tokens, budget <budget> tokens]`；
 * 没有尺寸时退回字节形状 `[image omitted: <name 或 id>, <size> bytes, budget <budget>]`。
 * 名字优先用附件的展示名，没有就用引用 id。占位只出现在发出去的请求里，不写
 * 进 record 或快照。
 * @param ref - 被省略的图片引用。
 * @param budgets - 这一步生效的两条图片预算。
 * @param tokens - 该图片的视觉 token 估算；没有尺寸时为 undefined。
 * @returns 交给模型的占位文本。
 */
function imageOmittedText(
  ref: ImageAttachmentRef,
  budgets: ImageRequestBudgets,
  tokens: number | undefined,
): string {
  if (tokens !== undefined) {
    return `[image omitted: ${ref.name ?? ref.id}, ~${tokens} tokens, budget ${budgets.tokens} tokens]`
  }
  return `[image omitted: ${ref.name ?? ref.id}, ${ref.size} bytes, budget ${budgets.bytes}]`
}

/** 预算判定里的一个图片槽位：有尺寸的图片只需估算，没有尺寸的要读字节才知道大小。 */
interface ImageSlot {
  /** 该图片的附件引用。 */
  readonly ref: ImageAttachmentRef
  /** 视觉 token 估算；没有尺寸时为 undefined。 */
  readonly tokens?: number
  /** 解码后的实际字节数；没有尺寸的图片读过字节后才有。 */
  size?: number
  /** 已读取的内联字节；被保留或参与字节判定的图片才有。 */
  image?: StoredImage
}

/** 图片解析与预算判定的结果：重写后的消息，以及本步实际内联图片的估算和。 */
interface ResolvedAttachments {
  /** 图片块都已内联或换成占位文本的消息数组。 */
  readonly messages: readonly ResolvedLlmMessage[]
  /** 本步实际内联图片的估算 token 和；没有可估算的图片时省略。 */
  readonly imageTokens?: number
  /** 本步是否出现过需要解析的 user 图片引用。 */
  readonly hasImages: boolean
  /** 实际内联的 user 图片张数；没有引用时为 0。 */
  readonly kept: number
}

/** 一步 user 图片解析的实现计划：保留前多少张、按哪套预算生成占位。 */
interface ImagePlan {
  /** 实际内联的张数；其余按出现顺序换成占位文本。 */
  readonly kept: number
  /** 本步生效的两条预算；未设置预算时省略，全部内联。 */
  readonly budgets?: ImageRequestBudgets
}

/**
 * 按 {@link ImagePlan} 重写消息里的 user 图片块。
 *
 * 保留的引用换成内联字节，其余换成占位文本；file 块不在这里处理。读字节由
 * 调用方给同步函数：loop 构造请求时先异步读完再调用，回放直接给映射，两处
 * 走同一份重写逻辑。
 * @param messages - 已组装、尚未发给适配器的消息。
 * @param plan - 保留张数与预算。
 * @param provider - route 的 provider 身份，决定保留图片的 token 估算口径。
 * @param read - 按引用取已读字节；保留的图片缺失是调用方的错误。
 * @returns 重写后的消息与本步实际内联图片的估算和。
 */
function applyImagePlan(
  messages: readonly LlmMessage[],
  plan: ImagePlan,
  provider: string,
  read: (ref: ImageAttachmentRef) => StoredImage,
): { messages: readonly ResolvedLlmMessage[]; imageTokens?: number } {
  const resolved: ResolvedLlmMessage[] = []
  let ordinal = 0
  let imageTokens: number | undefined
  for (const message of messages) {
    if (message.role !== 'user' || typeof message.content === 'string') {
      resolved.push(message as ResolvedLlmMessage)
      continue
    }
    const blocks: ResolvedContentBlock[] = []
    for (const block of message.content) {
      if (!isAttachmentImage(block)) {
        blocks.push(block)
        continue
      }
      const index = ordinal
      ordinal += 1
      const tokens = estimateImageTokensFor(provider, block.attachment)
      if (index < plan.kept) {
        const image = read(block.attachment)
        blocks.push({ type: 'image', mediaType: image.mediaType, data: image.data })
        if (tokens !== undefined) imageTokens = (imageTokens ?? 0) + tokens
      } else {
        if (plan.budgets === undefined) {
          throw new Error(`image attachment "${block.attachment.id}" was omitted without a budget`)
        }
        blocks.push({ type: 'text', text: imageOmittedText(block.attachment, plan.budgets, tokens) })
      }
    }
    resolved.push({ ...message, content: blocks })
  }
  return { messages: resolved, ...(imageTokens === undefined ? {} : { imageTokens }) }
}

/**
 * 把消息里的附件引用解析成内联字节，并按每请求图片预算省略超出的图片。
 *
 * 只处理 user 消息：tool 与 assistant 的图片不在这里解析，它们在 wire 上由
 * 适配器映射成确定性文本占位，因此不会把 base64 塞给不支持图片的角色，也不
 * 消耗这一步的图片预算。
 *
 * 判定分两遍。第一遍按出现顺序累计，第一次超预算就停：有尺寸的图片用
 * `estimateImageTokensFor()` 按 route 的 provider 口径计 token，没有尺寸的图片
 * 读字节按解码后大小计字节，停下的位置之后连字节都不读。第二遍在已判定范围内
 * 求最大可保留前缀（两套预算独立累计），于是省略的总是最后几张、且只省略必要
 * 的张数。
 *
 * 没有任何图片引用时原样返回，不碰 `ctx.attachments`；有引用但服务未挂载时
 * 显式报错，不静默跳过图片。内联字节与占位只用于这一步发出去的请求，不进日志；
 * 唯一进快照的是保留张数 `imageKept`（预算判定的结果），回放据此还原同样的
 * 内联/占位，但需要调用方提供图片字节。
 * @param ctx - 提供 `attachments` 服务的 context。
 * @param messages - 已组装、尚未发给适配器的消息。
 * @param budgets - 每请求图片的 token 与字节预算。
 * @param provider - route 的 provider 身份，决定视觉 token 的估算口径。
 * @returns 重写后的消息与本步实际内联图片的估算和。
 */
async function resolveAttachmentImages(
  ctx: Context,
  messages: readonly LlmMessage[],
  budgets: ImageRequestBudgets | undefined,
  provider: string,
): Promise<ResolvedAttachments> {
  const slots: ImageSlot[] = []
  for (const message of messages) {
    if (message.role !== 'user' || typeof message.content === 'string') continue
    for (const block of message.content) {
      if (!isAttachmentImage(block)) continue
      const tokens = estimateImageTokensFor(provider, block.attachment)
      slots.push({
        ref: block.attachment,
        ...(tokens === undefined ? {} : { tokens }),
      })
    }
  }
  if (slots.length === 0) return { messages: messages as unknown as ResolvedLlmMessage[], hasImages: false, kept: 0 }

  const attachments = ctx.get('attachments')
  if (attachments === undefined) {
    throw new Error(
      `image attachment "${slots[0]!.ref.id}" cannot be resolved: no attachment service is mounted `
        + '(ctx.attachments); mount an attachment provider such as @new-harness/attachment-local',
    )
  }
  await assertImageAdmission(attachments, slots)

  // 没有显式预算时全部内联；只有调用方显式设了预算才做省略。
  let kept = slots.length
  if (budgets !== undefined) {
    // 第一遍：增量判定，累计第一次超预算就停，后面的图片不再读字节。
    let stop = slots.length
    let tokens = 0
    let bytes = 0
    for (let index = 0; index < slots.length; index += 1) {
      const slot = slots[index]!
      if (slot.tokens !== undefined) {
        tokens += slot.tokens
        if (tokens > budgets.tokens) {
          stop = index
          break
        }
        continue
      }
      const stored = await attachments.read(slot.ref)
      const size = Buffer.byteLength(stored.data, 'base64')
      slot.image = stored
      slot.size = size
      bytes += size
      if (bytes > budgets.bytes) {
        stop = index
        break
      }
    }

    // 第二遍：求最大可保留前缀。第一遍停在第一个超额处，前缀一定落在判定范围内。
    const limit = Math.min(stop + 1, slots.length)
    kept = 0
    let keptTokens = 0
    let keptBytes = 0
    for (let index = 0; index < limit; index += 1) {
      const slot = slots[index]!
      if (slot.tokens !== undefined) {
        if (keptTokens + slot.tokens > budgets.tokens) break
        keptTokens += slot.tokens
      } else {
        const size = slot.size ?? 0
        if (keptBytes + size > budgets.bytes) break
        keptBytes += size
      }
      kept += 1
    }
  }

  // 第三遍：保留下来的图片先异步读完，再交给与回放共用的同步重写逻辑。
  const images = new Map<string, StoredImage>()
  for (let index = 0; index < kept; index += 1) {
    const slot = slots[index]!
    images.set(slot.ref.id, slot.image ?? await attachments.read(slot.ref))
  }
  const applied = applyImagePlan(
    messages,
    { kept, ...(budgets === undefined ? {} : { budgets }) },
    provider,
    (ref) => {
      const image = images.get(ref.id)
      if (image === undefined) {
        throw new Error(`image attachment "${ref.id}" was not read for this request`)
      }
      return image
    },
  )
  return {
    messages: applied.messages,
    ...(applied.imageTokens === undefined ? {} : { imageTokens: applied.imageTokens }),
    hasImages: true,
    kept,
  }
}

/**
 * 把 user 消息里的文件块换成确定性文本占位。
 *
 * 文件字节不解析、不进请求，也不参与图片预算：一份文件在模型看来就是
 * `[file <name> at <path>]` 这一行文本，模型要读内容就按路径调文件工具。只处理
 * user 消息——tool 与 assistant 的文件块由
 * 适配器映射成同一形状的占位；没有文件块的消息原样返回，不复制数组。
 * @param messages - 已组装、尚未发给适配器的消息。
 * @returns 文件块都已换成文本占位的消息数组。
 */
function collapseFileBlocks(messages: readonly ResolvedLlmMessage[]): readonly ResolvedLlmMessage[] {
  const hasFile = (message: ResolvedLlmMessage): boolean =>
    message.role === 'user'
    && typeof message.content !== 'string'
    && message.content.some((block) => block.type === 'file')
  if (!messages.some(hasFile)) return messages
  return messages.map((message): ResolvedLlmMessage => {
    if (!hasFile(message) || typeof message.content === 'string') return message
    const blocks: ResolvedContentBlock[] = message.content.map((block) =>
      block.type === 'file' ? { type: 'text', text: filePlaceholderText(block) } : block)
    return { ...message, content: blocks }
  })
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
 * 从构造好的请求压出 `prepareCall()` 的生成参数；写请求时与快照、header 共用这一处。
 * @param request - 这一步要发出去的请求，或 `prepareCall()` 的产物、`RequestHeader`。
 * @returns 只含已给出字段的生成参数；全未给出时是空对象。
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
 * 顺序固定：`deriveMessages()` → `context.assemble()`（含注入与工具 schema）→
 * `prepareCall()` 合并生成参数 → 拼 system 首条消息。任何一步抛出都不写
 * `request/header` / `request/snapshot`，让这一轮以失败收场。压缩不在这一层：
 * 它通过 `loop/before-step` 把替换事件写进 record，派生历史随之改变。
 * @param input - 这一步的材料来源。
 * @returns 请求本体、它的 system 文本，以及从同一份请求压出的快照与 hash。
 */
export async function buildRequest(input: BuildRequestInput): Promise<BuiltRequest> {
  const derived = input.record.deriveMessages().map(toLlmMessage)
  const allowTools = input.allowTools !== false
  const assembly = input.ctx.context.assemble({
    agentId: input.agentId,
    recordId: input.record.id,
    messages: derived,
    injected: input.injected,
    tools: allowTools ? input.ctx.tools.schemas(input.binding.toolFilter, input.scope) : [],
  })
  // 单次推理承诺没有工具面：context 的来源（而不是本步的输入）若仍贡献 schema，
  // 说明这份组装会让模型看到工具，失败关闭好过悄悄丢掉。
  if (!allowTools && assembly.tools.length > 0) {
    throw new Error(
      `agent mode "${input.binding.mode?.id ?? 'unknown'}" organization single must not expose tools, `
        + `but context assembly produced ${assembly.tools.length} tool schema(s)`,
    )
  }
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
  // 只有调用方显式设置预算时才做省略；没有预算就全部内联，不能默认替用户
  // 丢掉图片。DSH 对超限图片是显式报错/拒绝，而不是静默换占位。
  const imageBudget: ImageRequestBudgets | undefined =
    input.binding.imageTokenBudget === undefined && input.binding.imageBytesBudget === undefined
      ? undefined
      : {
        tokens: input.binding.imageTokenBudget ?? DEFAULT_IMAGE_REQUEST_TOKENS_BUDGET,
        bytes: input.binding.imageBytesBudget ?? DEFAULT_IMAGE_REQUEST_BYTES_BUDGET,
      }
  const resolved = await resolveAttachmentImages(
    input.ctx,
    assembly.messages,
    imageBudget,
    input.binding.route.provider,
  )
  const assembledMessages = collapseFileBlocks(resolved.messages)
  const request: ResolvedChatRequest = {
    route: prepared.route,
    messages: system === ''
      ? assembledMessages
      : [systemMessage(system), ...assembledMessages],
    // 工具面来自组装结果，而不是重新问注册表：deferred 工具的过滤与 context
    // 层贡献的 schema 都在 assembly.tools 里定型。没有工具时整项省略，与旧
    // 日志形状一致。
    tools: assembly.tools.length > 0 ? assembly.tools : undefined,
    ...generationOf(prepared),
  }
  // 快照只留 record 派生不出来的输入：历史消息由 record 每步重新派生（含压缩
  // 写入的替换事件），不重复存；system 文本与工具声明各取请求里的同一份事实，
  // header 与快照不会各写一份而漂移。
  const snapshot: RequestSnapshot = {
    system,
    injected: [...input.injected],
    ...(resolved.hasImages ? { imageKept: resolved.kept } : {}),
    tools: request.tools ?? [],
    context: { sections: assembly.sections, variables: assembly.variables },
  }
  return {
    request,
    system,
    snapshot,
    snapshotHash: requestSnapshotHash(snapshot),
    ...(resolved.imageTokens === undefined ? {} : { imageTokens: resolved.imageTokens }),
    ...(resolved.hasImages ? { imageBudget } : {}),
    // 窗口只来自模型能力：适配器没有能力钩子时不猜，header 里也不写分母。
    ...(prepared.model?.contextWindow === undefined
      ? {}
      : { contextWindow: prepared.model.contextWindow }),
  }
}

/**
 * 从构造好的请求压出这一步的 `request/header` 负载。
 *
 * 字段取自 `buildRequest()` 的产物，是 `prepareCall()` 的**准备值**；适配器可能在
 * wire 上补缺省值或丢不兼容参数，header 不承诺等于请求体。未给出的字段整项省略。
 *
 * 输入估算也在这里算：`estimateRequestTokens(request, { imageTokens })` 逐条消息
 * 累加文本与文件占位，加上工具声明，`imageTokens` 直接作为本次请求全部图片的
 * 估算总量记进 `images`（不是每张的平均值）。`total` 写进 `estimatedInputTokens`；
 * 两者同值，一个是总量字段，一个是分项之和。估算只落日志：它不改变请求或步预算。
 * @param request - `buildRequest()` 交出的请求。
 * @param step - 这一步在当轮里的序号，从 1 开始。
 * @param imageTokens - `buildRequest()` 给出的本步图片估算和（本次请求全部图片的
 *   总量）；没有可估算图片时省略，此时图片张数只进 `unknownImages`。
 * @param imageBudget - 本步生效的图片预算；没有 user 图片引用时省略。
 * @param contextWindow - `prepareCall()` 解析出的模型上下文窗口；没有能力时省略。
 * @returns 可交给 `record.append('request/header', …)` 的负载。
 */
export function requestHeader(
  request: ResolvedChatRequest,
  step: number,
  imageTokens?: number,
  imageBudget?: ImageRequestBudgets,
  contextWindow?: number,
): RequestHeader {
  const estimate = estimateRequestTokens(request, { imageTokens })
  return {
    step,
    provider: request.route.provider,
    model: request.route.model,
    ...generationOf(request),
    ...(imageTokens === undefined ? {} : { imageTokens }),
    ...(imageBudget === undefined
      ? {}
      : { imageTokenBudget: imageBudget.tokens, imageBytesBudget: imageBudget.bytes }),
    ...(request.tools === undefined || request.tools.length === 0
      ? {}
      : { tools: request.tools.map((tool) => tool.name) }),
    estimatedInputTokens: estimate.total,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    estimate,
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
 * 工具声明与 context 都没变时不会重复存快照，历史增长不影响它。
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
 * `replayRequests()` 的选项：只在需要把 user 图片还原成实发字节时给出。
 */
export interface ReplayRequestOptions {
  /**
   * 图片引用 id → 已读字节。
   *
   * 给出时重建会把保留下来的 user 图片内联、其余按 header 里的预算换成相同的
   * 占位文本；缺一张保留图片会报错。不给出时重建保留附件引用，纯校验路径
   * （`verifySession`）因此不读盘。
   */
  readonly images?: ReadonlyMap<string, StoredImage>
}

/**
 * 用一步之前的 record 事件与快照输入重建这一次请求。
 *
 * 历史与每一处派生共用同一个折叠（`deriveMessagesFromEvents`），压缩写入的替换
 * 事件因此与当时的请求同源。注入内容按 `ctx.context.assemble()` 的规则插在最后
 * 一条 user 消息之前——这里是同一套规则的纯函数版本，`assemble()` 改了插入策略
 * 就要跟着改。user 文件块总换成确定性文本占位；user 图片只有给了 `images` 才按
 * 快照里的 `imageKept` 与 header 预算还原成内联字节/占位文本。
 * @param header - 同一步的 `request/header`，提供路由与 `prepareCall()` 结果。
 * @param snapshot - 同一步的快照，提供 system、注入、工具与 context。
 * @param events - 这一步之前的 record 事件，按 seq 顺序，必须是密排前缀。
 * @param end - 前缀终点（不含）：seq 小于它的历史参与重建。
 * @param images - 图片引用 id → 已读字节；undefined 表示保留引用。
 * @returns 重建出的请求。
 */
function rebuildRequest(
  header: RequestHeader,
  snapshot: RequestSnapshot,
  events: readonly RecordEvent[],
  end: number,
  images: ReadonlyMap<string, StoredImage> | undefined,
): ChatRequest {
  const derived = deriveMessagesFromEvents(events.filter((event) => event.seq < end))
  const messages: LlmMessage[] = derived.map(toLlmMessage)
  if (snapshot.injected.length > 0) {
    const injected: LlmMessage[] = snapshot.injected.map((content) => userMessage(content))
    const last = messages[messages.length - 1]
    if (last?.role === 'user') messages.splice(messages.length - 1, 0, ...injected)
    else messages.push(...injected)
  }
  const replayBudgets: ImageRequestBudgets | undefined =
    header.imageTokenBudget === undefined && header.imageBytesBudget === undefined
      ? undefined
      : {
        tokens: header.imageTokenBudget ?? DEFAULT_IMAGE_REQUEST_TOKENS_BUDGET,
        bytes: header.imageBytesBudget ?? DEFAULT_IMAGE_REQUEST_BYTES_BUDGET,
      }
  const finalized = (images === undefined
    ? collapseFileBlocks(messages as unknown as ResolvedLlmMessage[])
    : collapseFileBlocks(applyImagePlan(
      messages,
      {
        kept: replayBudgets === undefined
          ? Number.POSITIVE_INFINITY
          : snapshot.imageKept ?? Number.POSITIVE_INFINITY,
        ...(replayBudgets === undefined ? {} : { budgets: replayBudgets }),
      },
      header.provider,
      (ref) => {
        const image = images.get(ref.id)
        if (image === undefined) {
          throw new Error(
            `replayed request cannot materialize image attachment "${ref.id}": pass it in ReplayRequestOptions.images`,
          )
        }
        return image
      },
    ).messages)) as unknown as readonly LlmMessage[]
  return {
    route: { provider: header.provider, model: header.model },
    messages: snapshot.system === ''
      ? finalized
      : [systemMessage(snapshot.system), ...finalized],
    tools: snapshot.tools.length > 0 ? snapshot.tools : undefined,
    ...generationOf(header),
  }
}

/**
 * 校验一段日志里没有已删除的旧快照字段。
 *
 * 旧格式把压缩后的历史写在 `request/snapshot` 的嵌套字段 `snapshot.compacted`
 * 上；当前格式从 record 折叠历史，这个字段不再存在。它只作为回放的入口检查：
 * 非持久化来源（内存 record、fork 前缀、导出后回放）也走 `replayRequests()`，
 * 命中就报错，不忽略、不迁移。持久化层的格式版本门由 session 包负责。
 * @param events - 要回放的事件。
 */
export function assertSnapshotFormat(events: readonly RecordEvent[]): void {
  for (const event of events) {
    if (event.type !== 'request/snapshot') continue
    const snapshot = (event.data as { snapshot?: unknown }).snapshot
    if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) continue
    if (!Object.hasOwn(snapshot, 'compacted')) continue
    throw new Error(
      `request/snapshot at seq ${event.seq} carries the removed snapshot.compacted field; `
        + 'this build derives history from the record and does not replay the old snapshot shape',
    )
  }
}

/**
 * 从 record 事件里重建每一步的请求。
 *
 * 入口先做 {@link assertSnapshotFormat}：旧快照形状直接报错。之后按事件顺序扫
 * 一遍：`request/snapshot` 写了内容的就用它，并核对它与 hash 一致；省略内容的
 * 沿用上一条快照，并核对 hash 与上一条相同；`request/header` 提供每一步的路由
 * 与生成参数；历史由 `deriveMessagesFromEvents` 折叠。任一核对失败说明日志被
 * 改过或写入端与重放端不是同一套 canonical 规则，直接报错而不是给出可疑请求。
 * @param events - 一段 record 事件，按 seq 顺序；通常来自 `record.events()`。
 * @param options - 可选的图片字节映射；给出时把 user 图片还原成实发内容。
 * @returns 每一步的步号、hash、快照与重建出的请求，顺序与日志一致。
 */
export function replayRequests(
  events: readonly RecordEvent[],
  options: ReplayRequestOptions = {},
): readonly ReplayedRequest[] {
  assertSnapshotFormat(events)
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
      request: rebuildRequest(header, snapshot, events, event.seq, options.images),
    })
  }
  return replayed
}
