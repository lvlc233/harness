/**
 * Workflow 引擎的公共类型：脚本钩子、运行选项、结果与保留的 subagent 记录。
 *
 * @module @new-harness/workflow/types
 */

/** `agent()` 的选项。 */
export interface WorkflowAgentOptions {
  /** 显示标签；缺省用 prompt 的前一段。 */
  readonly label?: string
  /** 模型 provider；映射为子 agent 的 route.provider。 */
  readonly provider?: string
}

/** 一次 `agent()` 调用的结果记录；失败也保留，便于脚本出错时回看。 */
export interface WorkflowAgentRecord {
  /** 调用序号，1-based。 */
  readonly index: number
  /** 传入的 prompt。 */
  readonly prompt: string
  /** 显示标签。 */
  readonly label?: string
  /** provider；未指定时省略。 */
  readonly provider?: string
  /** 完成的子 agent 文本；失败时省略。 */
  readonly result?: string
  /** 失败原因；成功时省略。 */
  readonly error?: string
  /** 开始/结束时间（epoch 毫秒）。 */
  readonly startedAt: number
  readonly endedAt?: number
}

/** `phase()` 记录。 */
export interface WorkflowPhase {
  /** 阶段名。 */
  readonly name: string
  /** 记录时间（epoch 毫秒）。 */
  readonly at: number
}

/** `log()` 记录。 */
export interface WorkflowLog {
  /** 日志文本。 */
  readonly message: string
  /** 记录时间（epoch 毫秒）。 */
  readonly at: number
}

/** 引擎运行脚本时使用的钩子；工具层把真实 subagent / 进度实现注入这里。 */
export interface WorkflowHooks {
  /**
   * 启动一个 subagent 并等待最终文本；失败必须 reject。
   * @param prompt - 任务文本。
   * @param options - 标签与 provider。
   * @param signal - 超时/取消信号；生产方可用于中断。
   * @returns 子 agent 最终文本。
   */
  runAgent(
    prompt: string,
    options: WorkflowAgentOptions,
    signal: AbortSignal,
  ): Promise<string>
}

/** 引擎选项；上限都按“超过就失败”理解，不是建议值。 */
export interface WorkflowEngineOptions {
  /** 整个脚本的超时毫秒（从 fork 起算）；默认 120000。超时会 kill 子进程。 */
  readonly timeoutMs?: number
  /** 脚本长度上限（字符）；默认 20000。 */
  readonly maxScriptLength?: number
  /** 同时运行的 subagent 数上限；默认 8。排队请求不并发启动。 */
  readonly maxConcurrentAgents?: number
  /** 单次运行的 subagent 总数上限（含排队中的请求）；默认 32。 */
  readonly maxTotalAgents?: number
  /** 单次 `parallel()` / `pipeline()` 的 item 数上限；默认 64。 */
  readonly maxParallelItems?: number
  /** 同步初始片超时毫秒；默认 5000。脚本在第一个 `await` 之前超过它会失败。 */
  readonly syncSliceTimeoutMs?: number
  /** 外部取消信号；触发时 kill 子进程并中断已启动的 subagent。 */
  readonly signal?: AbortSignal
  /** 子进程启动后的诊断回调；参数是 pid，仅用于观测，不参与运行控制。 */
  readonly onRuntimeStart?: (pid: number) => void
}

/** 失败类型；`crash` 表示子进程崩溃/通道断开，`cancelled` 表示调用方取消。 */
export type WorkflowFailureKind = 'script' | 'timeout' | 'invalid-script' | 'invalid-result' | 'crash' | 'cancelled'

/** 引擎结果：成功带 JSON 值，失败带可读错误；两者都保留进度与 subagent 记录。 */
export type WorkflowOutcome =
  | {
    /** 成功。 */
    readonly ok: true
    /** 脚本返回值（已校验可 JSON 序列化）。 */
    readonly result: unknown
    /** 已完成的 subagent 记录。 */
    readonly agents: readonly WorkflowAgentRecord[]
    /** 阶段记录。 */
    readonly phases: readonly WorkflowPhase[]
    /** 日志记录。 */
    readonly logs: readonly WorkflowLog[]
    /** 运行耗时（毫秒）。 */
    readonly durationMs: number
  }
  | {
    /** 失败。 */
    readonly ok: false
    /** 失败原因。 */
    readonly error: string
    /** 失败类型。 */
    readonly errorKind: WorkflowFailureKind
    /** 已完成的 subagent 记录。 */
    readonly agents: readonly WorkflowAgentRecord[]
    /** 阶段记录。 */
    readonly phases: readonly WorkflowPhase[]
    /** 日志记录。 */
    readonly logs: readonly WorkflowLog[]
    /** 运行耗时（毫秒）。 */
    readonly durationMs: number
  }
