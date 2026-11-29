/**
 * loop 层的领域词汇：一个 agent 与它的 record、模型路由之间的绑定。
 *
 * 这里只有形状；绑定如何被校验、一轮如何执行在 `index.ts`。
 * 绑定的形状由 loop 定义，agent 只把它当作不透明的 driver 负载原样透传。
 *
 * @module @new-harness/loop/types
 */

import type { LlmCallControls, LlmMessage, ModelRoute, ToolSchema } from '@new-harness/llm'
import type { RecordId } from '@new-harness/record'

/**
 * loop driver 的创建负载：告诉这个 agent 往哪条 record 写、走哪个模型路由、
 * 用哪组显式生成参数。
 *
 * 创建方式：`ctx.agents.create({ driver: { record, route, controls? } })`。
 * 绑定每轮解析一次；缺字段或 record 未注册时，该轮以 `agent/error` 失败，
 * 驱动循环继续存活，后续输入仍会重新解析。
 */
export interface LoopBinding {
  /** 本 agent 写入的 record。 */
  readonly record: RecordId
  /** 模型路由。 */
  readonly route: ModelRoute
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
  /** 组装前压缩历史的可选函数；缺省不压缩。 */
  readonly compact?: (messages: readonly LlmMessage[]) => readonly LlmMessage[] | Promise<readonly LlmMessage[]>
  /** 本次组装可见工具 schema 的过滤器；缺省可见全部。 */
  readonly toolFilter?: (tool: ToolSchema) => boolean
  /** 额外的父 scope key，从远到近；用于子 agent 继承父工具。 */
  readonly scopeParents?: readonly string[]
  /** 追加到系统消息后的文本；子 agent 的 preset prompt。 */
  readonly systemPrompt?: string
  /**
   * 每请求图片总预算，按图片解码后的字节计；必须是正整数。
   *
   * 缺省 8 MiB（`DEFAULT_IMAGE_REQUEST_BYTES_BUDGET`）。一次请求里解析出的图片
   * 字节总和超过它时，`buildRequest()` 从最后一张开始把图片换成占位文本，直到
   * 总和回到预算内。占位只影响发出去的请求；record、`request/snapshot` 与重放
   * 仍然只有附件引用。
   */
  readonly imageBytesBudget?: number
}
