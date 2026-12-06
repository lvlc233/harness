/**
 * loop 层的领域词汇：一个 agent 与它的 record、模型路由之间的绑定。
 *
 * 这里只有形状；绑定如何被校验、一轮如何执行在 `index.ts`。
 * 绑定的形状由 loop 定义，agent 只把它当作不透明的 driver 负载原样透传。
 *
 * @module @new-harness/loop/types
 */

import type { LlmCallControls, LlmMessage, ModelRoute, ToolSchema } from '@new-harness/llm'
import type { AgentMode } from '@new-harness/mode'
import type { RecordId } from '@new-harness/record'

/**
 * 会话 token 预算上限；形状与会话头里的 `SessionBudget` 一致。
 *
 * `maxTotalTokens` 必填；分项上限省略表示不单独限制。判断语义是会话累计：
 * 从会话开头所有已记录的 `assistant/attempt.usage` 累加（失败与取消的尝试同样
 * 计入）。
 */
export interface LoopBudgetLimits {
  /** 输入 token 上限。 */
  readonly maxInputTokens?: number
  /** 输出 token 上限。 */
  readonly maxOutputTokens?: number
  /** 输入+输出合计上限。 */
  readonly maxTotalTokens: number
}

/**
 * loop 运行期的预算状态：上限 + 已用累计。
 *
 * 组装层创建并持有同一个对象，循环每轮重读；loop 在每次真实 provider 调用结束
 * 时按 `assistant/attempt.usage` 原地累加 `used`。`used` 由组装层在 resume 时按
 * record 里已记录的 attempt usage 重建，所以重启后累计不会丢。
 */
export interface LoopBudgetState {
  /** 生效的上限；未设置预算时省略。 */
  limits?: LoopBudgetLimits
  /** 会话累计用量，由 loop 原地更新。 */
  readonly used: {
    /** 累计输入 token。 */
    inputTokens: number
    /** 累计输出 token。 */
    outputTokens: number
  }
}

/**
 * 会话级模型选择：provider、模型与会话级推理力度覆盖。
 *
 * 组装层持有同一个对象并原地更新；loop 在**每次请求**构造前读取它，因此切换
 * 从下一次请求生效，已经构造好、正在流式执行的请求保持启动时的选择。字段是
 * 可写的：这就是运行时切换的入口，只由组装层（`Harness.selectModel()`）改。
 */
export interface ModelSelection {
  /** provider 身份。 */
  provider: string
  /** provider 理解的模型名。 */
  model: string
  /**
   * 会话级推理力度覆盖；省略时回落到绑定的 `controls.reasoningEffort` 与
   * provider 配置默认值。
   */
  reasoningEffort?: string
}

/**
 * loop driver 的创建负载：告诉这个 agent 往哪条 record 写、走哪个模型路由、
 * 用哪组显式生成参数。
 *
 * 创建方式：`ctx.agents.create({ driver: { record, route, mode } })`。
 * 绑定每轮解析一次；缺字段或 record 未注册时，该轮以 `agent/error` 失败，
 * 驱动循环继续存活，后续输入仍会重新解析。
 */
export interface LoopBinding {
  /** 本 agent 写入的 record。 */
  readonly record: RecordId
  /**
   * 运行这个 agent 的 Agent 模式：能力组织契约。
   *
   * 必填：模式由调用方按 home 解析后显式传入（装配层 `@new-harness/base`、
   * 子 agent provider）；loop 不为缺失的模式选缺省，缺了就是这一轮失败。
   * loop 按 `organization` 执行 single / tool-loop / sequence，组织方式要求的
   * 能力没有声明时失败关闭。
   */
  readonly mode: AgentMode
  /** 模型路由。 */
  readonly route: ModelRoute
  /**
   * 会话级模型选择；提供时每次请求前读取，切换后下一次请求生效。
   * 省略时固定用 `route`。
   */
  readonly selection?: ModelSelection
  /**
   * 显式生成参数；每步交给 `ctx.llm.prepareCall(route, controls)` 合并。
   *
   * 只放配置面显式给的值；provider 默认值与模型上限由 `prepareCall()` 补齐，
   * `stop` 没有默认层、写了才生效，因此这里保持为空就是“全部走默认”。
   */
  readonly controls?: LlmCallControls
  /** 一轮里允许的最大 step 数；缺省 8。 */
  readonly maxSteps?: number
  /** 同一步内工具调用的并发上限；缺省由 tools 服务决定。 */
  readonly maxParallelToolCalls?: number
  /**
   * 组装前压缩历史的可选函数；缺省不压缩。
   *
   * 契约：没有改写输入时必须返回**同一个数组引用**（内建压缩器在预算内就是
   * 原样返回）。loop 用引用比较判断是否改写：改写后的输出会写进
   * `request/snapshot.compacted` 以便回放；未改写则回放从 record 重新派生。
   * 返回内容相同的新数组会被当成改写（日志多存一份，但结果仍正确）。
   */
  readonly compact?: (messages: readonly LlmMessage[]) => readonly LlmMessage[] | Promise<readonly LlmMessage[]>
  /** 本次组装可见工具 schema 的过滤器；缺省可见全部。 */
  readonly toolFilter?: (tool: ToolSchema) => boolean
  /**
   * 会话级 token 预算状态；省略表示不设预算（行为与旧版一致）。
   *
   * 组装层持有该对象：`limits` 可被运行时更新（下一条检查生效），`used` 由 loop
   * 累加。loop 在每步请求前检查一次，并在每次真实 provider 调用结束后按 attempt
   * 的 usage 累加再检查；超限时当前轮以 `budget exceeded: …` 失败，不再发下一步
   * 请求或执行工具。
   */
  readonly budget?: LoopBudgetState
  /** 额外的父 scope key，从远到近；用于子 agent 继承父工具。 */
  readonly scopeParents?: readonly string[]
  /** 追加到系统消息后的文本；子 agent 的附加 prompt。 */
  readonly systemPrompt?: string
  /**
   * 每请求图片 token 预算；必须是正整数。
   *
   * 缺省 4096（`DEFAULT_IMAGE_REQUEST_TOKENS_BUDGET`）。有尺寸的图片（引用上
   * 带 `width`/`height`）按 `estimateImageTokens()` 的估算累计，超过预算时
   * `buildRequest()` 从最后一张开始换成带 token 数的占位文本。没有尺寸的图片
   * 估算不出 token，回落到 {@link imageBytesBudget} 按字节计；两套预算互相
   * 独立。占位只影响发出去的请求；record、`request/snapshot` 与重放仍然只有
   * 附件引用。
   */
  readonly imageTokenBudget?: number
  /**
   * 每请求图片字节预算，按图片解码后的字节计；必须是正整数。
   *
   * 缺省 8 MiB（`DEFAULT_IMAGE_REQUEST_BYTES_BUDGET`）。它只约束**没有尺寸**
   * 的图片（旧日志，或写入时文件头解析失败）：这些图片按字节累计，超过预算
   * 时从最后一张开始换成占位文本。有尺寸的图片走 {@link imageTokenBudget}，
   * 不消耗字节预算。占位只影响发出去的请求；record、`request/snapshot` 与
   * 重放仍然只有附件引用。
   */
  readonly imageBytesBudget?: number
}
