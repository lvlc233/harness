/**
 * record 层的公共词汇：标识、可合并扩展的 event 表、模型消息，
 * 以及替换跨度契约。这里只有形状；行为在 `record.ts`，service 在
 * `index.ts`。
 *
 * @module @new-harness/record/types
 */

import type { Branded } from '@new-harness/brand'
import type { FileAttachmentRef, ImageAttachmentRef } from '@new-harness/attachment'

/** 单个 record 的稳定标识。 */
export type RecordId = Branded<'RecordId'>

/** 单个已提交 event 的从零开始的位置。 */
export type RecordSeq = number

/** tool 调用的标识；与 record id、agent id 在类型上不可互换。 */
export type CallId = Branded<'CallId'>

/** assistant 消息里请求的一次工具调用。 */
export interface AssistantToolCall {
  /** 与随后 tool/result 配对的调用 id。 */
  readonly callId: CallId
  /** 工具名。 */
  readonly name: string
  /** 模型给出的原始 JSON 字符串。 */
  readonly arguments: string
}

/**
 * 用户消息里的一张图片：只带已存储的附件引用。
 *
 * 日志从不写图片字节，record 只接受附件引用。请求组装与附件存储的输入边界
 * 仍接受内联 base64 作为兼容输入（`@new-harness/llm` 的图片块校验、attachment
 * 的 `put()`／`putFile()`），但写进 record 的只能是引用。
 */
export type MessageImageBlock = {
  /** 块类型判别字段。 */
  readonly type: 'image'
  /** 不可变图片字节的引用。 */
  readonly attachment: ImageAttachmentRef
}

/**
 * 用户消息里的一份文件：只带已存储的文件引用。
 *
 * 文件字节不进日志；日志只留引用，派生消息把它交给请求组装层换成文本占位。
 */
export interface MessageFileBlock {
  /** 块类型判别字段。 */
  readonly type: 'file'
  /** 不可变文件字节的引用。 */
  readonly attachment: FileAttachmentRef
}

/**
 * assistant 回复里的一段推理内容：Anthropic thinking / OpenAI reasoning_content。
 *
 * 只属于 assistant 历史：`tool/result` 与 `user/message` 的 blocks 都不接受它。
 * `signature` 是 provider 为回放签发的凭据，没有时省略。
 */
export interface MessageReasoningBlock {
  /** 块类型判别字段。 */
  readonly type: 'reasoning'
  /** 推理正文。 */
  readonly text: string
  /** provider 签发的回放凭据；没有时省略。 */
  readonly signature?: string
}

/** 日志里一条消息的内容块。 */
export type MessageBlock =
  | { readonly type: 'text'; readonly text: string }
  | MessageReasoningBlock
  | MessageImageBlock
  | MessageFileBlock

/** `Record.appendUserMessage()` 接受的图片输入：只接受已存储的引用。 */
export type UserMessageImageInput = MessageImageBlock

/** `Record.appendUserMessage()` 接受的文件输入：只能是已存储的引用。 */
export type UserMessageFileInput = MessageFileBlock

/** `Record.appendUserMessage()` 接受的内容块。 */
export type UserMessageBlockInput =
  | { readonly type: 'text'; readonly text: string }
  | UserMessageImageInput
  | UserMessageFileInput

/** `Record.appendUserMessage()` 的输入。 */
export interface UserMessageInput {
  /** 扁平文本；投影与旧读取方仍用它。 */
  readonly content: string
  /** 完整内容块；图片与文件都只接受已存储的引用。 */
  readonly blocks?: readonly UserMessageBlockInput[]
  /**
   * 来源标签，原样写进事件；用户直接输入通常省略，排队执行写 `queue`，
   * 运行中注入写 `steer`。它不改变派生消息的内容，只供历史与审计读取。
   */
  readonly source?: string
}

/** 从日志派生出来的一条模型可见消息。 */
export type Message =
  | {
    readonly role: 'user'
    /** 扁平文本；带块时是各文本块拼起来的那份，供标题、检索与旧读取方使用。 */
    readonly content: string
    /** 带块时的事件内容块，按原顺序；纯文本消息没有这个字段。 */
    readonly blocks?: readonly MessageBlock[]
  }
  | {
    readonly role: 'assistant'
    readonly content: string
    readonly toolCalls?: readonly AssistantToolCall[]
    /** 带块时的内容块（推理块、图片引用等）；纯文本回复没有这个字段。 */
    readonly blocks?: readonly MessageBlock[]
  }
  | {
    readonly role: 'tool'
    readonly callId: CallId
    readonly content: string
    /** 该结果是否代表工具失败；缺省表示成功。 */
    readonly isError?: boolean
    /** 工具返回的内容块（图片引用等）；纯文本结果没有这个字段。 */
    readonly blocks?: readonly MessageBlock[]
  }

/** 一次模型调用的 token 用量。 */
export interface TokenUsage {
  /** 输入总 token（包含缓存读与缓存写）。 */
  readonly inputTokens: number
  /** 输出 token。 */
  readonly outputTokens: number
  /** 输入中从缓存读取的 token；已包含在 `inputTokens` 内，只有回执带字段时出现。 */
  readonly cacheReadTokens?: number
  /** 输入中写入缓存的 token；已包含在 `inputTokens` 内，只有回执带字段时出现。 */
  readonly cacheWriteTokens?: number
}

/**
 * 一轮为什么由这种方式接：判定给了谁、谁实际开工、判定本身用了哪个模型。
 *
 * 只记这一轮开始时的那一次判定，不记之后的换方式请求。`mode` 是判定给的方式，
 * 判定失败时省略；`active` 是这一轮实际开工的方式；`switchedFrom` 在真的换过
 * 方式时给出换之前那一个——「换没换」看它有没有，不靠比较 `mode` 与 `active`：
 * 判成当前这种方式是没换，判成别的方式并换过去之后两个字段恰好相等。
 * `provider` / `model` 是判定那次调用真正落到的地方；判定复用会话模型时它们与
 * 这一轮的 `request/header` 相同，判定者配了别的模型时不同。判定在发出请求前
 * 就失败（配置的 provider 不存在）时这两个字段省略：那时没有调用，也就没有落点。
 *
 * `error` 表示这一轮没能按判定开工，有两种：判定本身失败（`mode` 省略），
 * 以及判定成了但换方式失败（`mode` 保留、`active` 是没换成的那个方式）。
 */
export interface ModeDecisionData {
  /** 判定给的方式 id；判定失败时省略。 */
  readonly mode?: string
  /** 这一轮实际开工的方式 id。 */
  readonly active: string
  /** 这一轮开工前换过方式的话，换之前的方式 id；没换时省略。 */
  readonly switchedFrom?: string
  /** 判定那次调用使用的 provider；判定未发出请求时省略。 */
  readonly provider?: string
  /** 判定那次调用使用的模型；判定未发出请求时省略。 */
  readonly model?: string
  /** 判定者给的一句人话理由；判定失败或没给理由时省略。 */
  readonly reason?: string
  /** 判定从开始到拿到结论的毫秒数；判定失败时省略。 */
  readonly ms?: number
  /** 判定那次调用报告的 token 用量；没带时省略。 */
  readonly usage?: TokenUsage
  /** 这一轮没能按判定开工的原因文本；按判定开工时省略。 */
  readonly error?: string
}

/**
 * 调用方放进 `AgentInput.metadata` 的键：本轮判定。
 *
 * loop 读到它才在 `turn/start` 之后写一条 `mode/decided`；没有这个键的轮（排队
 * 执行、steering 注入、子代理）不写。agent 层原样透传，不解释。
 */
export const MODE_DECISION_KEY = 'mode-decision'

/** 日志 event 类型的可合并扩展表。 */
export interface RecordEventMap {
  /** 一轮开始；`input` 是触发这一轮的用户输入。 */
  'turn/start': { input: string; source?: string }
  /** 这一轮的判定事实；见 {@link ModeDecisionData}。 */
  'mode/decided': ModeDecisionData
  /** 一轮结束；记录步数与结果。 */
  'turn/end': { steps: number; outcome: 'completed' | 'failed' | 'cancelled' }
  /** 一步开始；`index` 从 1 开始。 */
  'step/start': {
    index: number
  }
  /**
   * 一步的请求头：这一步用哪条模型路由、模型当步能看到哪些工具，以及这一步的
   * 输入 token 估算。
   *
   * 估算由 loop 在写 header 时算好，是本地启发式（`@new-harness/llm-token-meter`
   * 的字符级口径），不是 provider 回执的精确计费；record 只存数字，不 import
   * 那个估算包，所以这里写内联形状。三个估算字段都是可选的：没有估算的日志
   * （或其他写入方写的 header）保持只有路由与工具名的形状。
   */
  'request/header': {
    step: number
    provider: string
    model: string
    /** 当步请求里声明的工具名，按 schema 顺序；没有工具时省略。 */
    tools?: readonly string[]
    /** 本步请求的输入 token 估算；loop 写入。 */
    estimatedInputTokens?: number
    /** 估算所用的上下文窗口；模型能力没有声明时省略。 */
    contextWindow?: number
    /** 估算构成。 */
    estimate?: {
      /** 纯文本 token。 */
      text: number
      /** 文件块占位文本的 token。 */
      files: number
      /** 工具声明序列化后的 token。 */
      tools: number
      /** 图片 token：本次请求全部图片的估算总量；没有图片口径时是 0。 */
      images: number
      /** 没有计入 `total` 的图片张数。 */
      unknownImages: number
      /** 上面各项之和。 */
      total: number
    }
  }
  /**
   * 一次真实 provider 调用；`step` 对应它所在的步。
   *
   * 每次真实调用一条，成功也算：重试与 fallback 的每一跳各写一条，`attempt`
   * 编号来自调用链。`provider` / `model` 是这次尝试真正落到的地方，fallback 后
   * 与 `request/header` 里的路由不同。`usage` 是 provider 在终止事件里带回的计量；
   * 失败不代表没花 token，带上它 pricing 才能把这次调用计入成本。
   * `firstTokenMs` / `durationMs` 是 loop 从注册表报告里原样写入的实测耗时。
   */
  'assistant/attempt': {
    step: number
    /** 这次尝试在整条调用链里的序号；从 1 开始。 */
    attempt: number
    /** 这次尝试真正调用的 provider。 */
    provider: string
    /** 这次尝试使用的模型。 */
    model: string
    outcome: 'completed' | 'failed' | 'cancelled'
    /** 失败或取消的分类文本，形如 `<CODE>: <message>`；成功时省略。 */
    error?: string
    /**
     * 失败分类的原文，只进日志（log-only）。
     *
     * 用户面只读 {@link RecordEventMap['assistant/attempt'].error}；provider 的
     * 原文写在这里，客户端不读、不渲染。上下文窗口失败时 `error` 是稳定文本
     * `<CODE>: <TEXT>`，原文只落在这个字段。
     */
    errorDetail?: string
    /** provider 在终止事件里带回的 token 用量；没带时省略。 */
    usage?: TokenUsage
    /**
     * 这次尝试开始到第一个非终止事件的毫秒数（整数）。
     *
     * 这个 attempt 没有产出任何事件时省略：只记 `durationMs`。
     */
    firstTokenMs?: number
    /** 这次尝试开始到终止事件的毫秒数（整数）；构建 provider 就失败的 attempt 不记。 */
    durationMs?: number
  }
  /**
   * 一步结束；记录这一步发出的工具调用数。
   *
   * 成功步只写 `{ index, toolCalls }`，形状与旧日志一致。两种失败再带
   * `outcome` 与 `error`：请求构造阶段就失败、从未写出 `request/header` /
   * `request/snapshot` 的步，以及请求已发出但模型输出被截断
   * （`finishReason='length'`）的步。前者回放据「没有请求证据」记成未发出请求；
   * 后者已写 header/snapshot，回放仍按发出去的请求重建。
   */
  'step/end': {
    /** 这一步在当轮里的序号，从 1 开始。 */
    index: number
    /** 这一步发出的工具调用数；截断或请求没发出时为 0。 */
    toolCalls: number
    /** 失败终态（请求构造失败或模型截断）；成功步省略。 */
    outcome?: 'failed' | 'cancelled'
    /** 失败说明，形状 `<CODE>: <message>` 或原始错误文本；成功步省略。 */
    error?: string
  }
  /**
   * 一条用户提示词；`content` 是扁平文本，`blocks` 承载带图片时的完整内容。
   *
   * `source` 只记录来源（例如 `queue`、`steer`），派生消息与模型请求不受它影响。
   */
  'user/message': { content: string; blocks?: readonly MessageBlock[]; source?: string }
  /**
   * 一条 assistant 回复；可携带它请求的工具调用。
   *
   * token 用量不在这里：它属于那次真实 provider 调用，记在 `assistant/attempt`。
   */
  'assistant/message': {
    content: string
    toolCalls?: readonly AssistantToolCall[]
    /** 回复的内容块：推理块与图片引用走这条路径，纯文本回复省略。 */
    blocks?: readonly MessageBlock[]
  }
  /**
   * 一次工具调用真正开始执行：参数解析、scope 校验与 guards 都已通过，
   * `tool.execute()` 即将被调用。
   *
   * 恢复时用它区分两种悬空调用：有 `tool/call` 而没有 `tool/result` 说明调用
   * 可能已经执行过，副作用未知；两者都没有说明调用从未开始，可以安全重试。
   * 它只进日志，不投影进模型历史。
   */
  'tool/call': { callId: CallId; name: string }
  /** 一条 tool 结果，绑定到它所应答的调用；`isError` 区分失败与正常文本。 */
  'tool/result': {
    callId: CallId
    content: string
    isError?: boolean
    /**
     * 工具返回的内容块；工具返回图片时带图片引用。
     *
     * 图片必须是已存在的附件引用，工具不把内联 base64 写进日志；纯文本结果
     * 保持只有 `content` 的形状。
     */
    blocks?: readonly MessageBlock[]
  }
  /**
   * 一次检查点刷新失败。
   *
   * @deprecated 不再写入。提交点前置到 `append()` 之后，失败当场抛出，现场就是
   * 调用栈，为它写一条事件是在为一个不可能落盘的失败留痕。类型保留是因为旧
   * 会话文件里可能有这种行：读取不校验事件类型，它们仍然读得回来。
   */
  'checkpoint/failed': {
    /** 失败发生在哪个屏障：`step` / `request` / `tool`。 */
    barrier: 'step' | 'request' | 'tool'
    /** 持久化层报告的失败文本。 */
    error: string
  }
  /**
   * 一个后台任务的注册；由任务注册表在启动提交时同步追加。
   *
   * 同一 id 的 `job/end` 缺失表示结算没有被记录（进程在任务结束前退出/崩溃）：
   * 读日志的一方必须把它当成**不完整历史**，不能推断它是完成还是失败，也不能
   * 重放执行。
   */
  'job/start': {
    /** 任务 id，形如 `<kind>-<16 位小写十六进制>`。 */
    id: string
    /** 任务类型，例如 `shell`。 */
    kind: string
    /** 一行可读标签；不承载命令输出。 */
    label: string
    /** 启动时间（epoch 毫秒），与事件时间同源。 */
    startedAt: number
    /** 发起任务的工具名；可省略。 */
    tool?: string
  }
  /**
   * 一个后台任务的结算；同一 id 至多一条。
   *
   * 状态只记结算事实：`completed` 表示正常结束（退出码可能非 0），`killed` 表示
   * 被取消（模型、用户或 teardown），`failed` 表示生产方报告失败（启动失败、
   * 取消异常等）。逐条输出的历史不在这里，输出环只在内存。
   */
  'job/end': {
    /** 与 `job/start` 相同的任务 id。 */
    id: string
    /** 结算状态。 */
    status: 'completed' | 'killed' | 'failed'
    /** 进程退出码；没有进程或不可用时省略。 */
    exitCode?: number | null
    /** 结算时间（epoch 毫秒）。 */
    endedAt: number
    /** 结算说明，例如取消原因；没有时省略。 */
    detail?: string
  }
}

/** {@link RecordEventMap} 中声明的全部 event 类型。 */
export type RecordEventType = keyof RecordEventMap

/** 一个已提交、不可变的日志 event。 */
export interface RecordEvent<T extends RecordEventType = RecordEventType> {
  readonly seq: RecordSeq
  /** event 提交时记录的 epoch 毫秒时间戳。 */
  readonly time: number
  readonly type: T
  readonly data: RecordEventMap[T]
}

/**
 * 一条替换事件改写的可见历史：`[startSeq, endSeq]` 跨度内的消息不再参与派生，
 * 由 {@link ReplacementData.message} 在跨度起点（`startSeq`）输出。
 *
 * record 只认形状，不认压缩词汇；事件类型由声明方通过 `RecordEventMap` 的模块
 * 合并加进来，`replace` 字段只允许出现在 {@link REPLACEMENT_EVENT_TYPES} 列出的
 * 类型上。
 */
export interface ReplacementData {
  /** 被改写的第一个事件 seq；替换消息也输出在这个位置。 */
  readonly startSeq: RecordSeq
  /** 被改写的最后一个事件 seq；必须小于替换事件自身的 seq。 */
  readonly endSeq: RecordSeq
  /** 替换跨度内全部可见历史的模型消息。 */
  readonly message: Message
}

/**
 * 允许携带 `replace` 的封闭事件类型表；新增替换类型必须改这里。
 *
 * 折叠只按这张表认替换：其余类型即使恰好带一个 `replace` 字段也不能改写历史，
 * `append()` 与 `deriveMessageEntries()` 都直接拒绝。
 */
export const REPLACEMENT_EVENT_TYPES = Object.freeze([
  'compaction/prune',
  'compaction/checkpoint',
] as const)

/** 一次悬空工具调用的修复记录。 */
export interface RepairedToolCall {
  /** 中断的调用 id。 */
  readonly callId: string
  /** 调用的工具名。 */
  readonly toolName: string
  /**
   * 恢复时能确定的事实：`not-started` 表示没有 `tool/call`，调用从未开始；
   * `outcome-unknown` 表示有 `tool/call`、没有结果，可能已经执行。
   */
  readonly status: 'not-started' | 'outcome-unknown'
}

/** fork 出来的 record 携带的来源信息。 */
export interface RecordMeta {
  /** fork 复制其前缀的来源 record。 */
  readonly forkedFrom?: RecordId
  /** 从来源继承的已复制 event 数量。 */
  readonly inheritedEventCount?: number
}