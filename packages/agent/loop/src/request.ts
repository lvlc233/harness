/**
 * 模型请求的唯一构造点：把一个 agent 绑定的一步材料（record 派生历史、压缩、
 * context 组装、system prompt、生成参数）收敛成一次 `ChatRequest`，并把它压成
 * 同一步的 `request/header`。
 *
 * step 循环只调用这里，不再自己拼 system / messages / header。请求快照归
 * 后续的 B′，本模块目前只交出请求与 system 文本。
 *
 * @module @new-harness/loop/request
 */

import type { Context } from 'cordis'
import type { AgentId } from '@new-harness/agent'
import type { Message, Record as RecordLog } from '@new-harness/record'
import type { ChatRequest, LlmMessage } from '@new-harness/llm'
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

/** 一步的构造结果：要发出去的请求，以及它的 system 文本。 */
export interface BuiltRequest {
  /** 可直接交给 `ctx.llm.stream()` 的请求。 */
  readonly request: ChatRequest
  /** 已拼好的 system 文本；为空表示请求不带 system 消息。 */
  readonly system: string
}

/**
 * 一步的 `request/header` 负载：这一步真正生效的路由、生成参数与工具名。
 *
 * `step` / `provider` / `model` / `tools` 与 record 的 event 形状一致；生成参数
 * 在这些字段缺席时整项省略，与本包 README 记录的形状一致。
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
 * 把 record 派生出来的消息翻译成 llm 的消息形状。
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
  return { role: message.role, content: message.content }
}

/**
 * 构造一步要发出去的模型请求。
 *
 * 顺序固定：`deriveMessages()` → 可选压缩 → `context.assemble()`（含注入与
 * 工具 schema）→ `prepareCall()` 合并生成参数 → 拼 system 首条消息。任何一步
 * 抛出都不写 `request/header`，让这一轮以失败收场。
 * @param input - 这一步的材料来源。
 * @returns 请求本体与它的 system 文本。
 */
export async function buildRequest(input: BuildRequestInput): Promise<BuiltRequest> {
  const derived = input.record.deriveMessages().map(toLlmMessage)
  const messages = input.binding.compact === undefined
    ? derived
    : await input.binding.compact(derived)
  const assembly = input.ctx.context.assemble({
    agentId: input.agentId,
    recordId: input.record.id,
    messages,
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
  const request: ChatRequest = {
    route: prepared.route,
    messages: system === ''
      ? assembly.messages
      : [{ role: 'system', content: system }, ...assembly.messages],
    // 工具面来自组装结果，而不是重新问注册表：deferred 工具的过滤与 context
    // 层贡献的 schema 都在 assembly.tools 里定型。没有工具时整项省略，与旧
    // 日志形状一致。
    tools: assembly.tools.length > 0 ? assembly.tools : undefined,
    ...(prepared.reasoningEffort === undefined ? {} : { reasoningEffort: prepared.reasoningEffort }),
    ...(prepared.maxTokens === undefined ? {} : { maxTokens: prepared.maxTokens }),
    ...(prepared.temperature === undefined ? {} : { temperature: prepared.temperature }),
    ...(prepared.stop === undefined ? {} : { stop: prepared.stop }),
  }
  return { request, system }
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
    ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
    ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(request.stop === undefined ? {} : { stop: request.stop }),
    ...(request.tools === undefined || request.tools.length === 0
      ? {}
      : { tools: request.tools.map((tool) => tool.name) }),
  }
}
