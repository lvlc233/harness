/**
 * Workflow 纯引擎：把一个脚本体放进隔离的 vm context 执行，向脚本提供
 * `agent()/parallel()/pipeline()/phase()/log()`，等待最终返回值。
 *
 * vm 不是安全边界：它只遮住 Node 全局（没有 require/process/fs/网络），真正的
 * 执行授权在工具层——调用 `ctx.approval` 审阅脚本原文，拒绝/无通道时根本不进这里。
 * 这里的超时一是 vm 的同步 `timeout`（防死循环），二是整体 Promise 计时器（超过
 * 后 abort 信号交给 agent 生产方，脚本自己的 Promise 无法被强杀，如实记录为超时）。
 *
 * @module @new-harness/workflow/engine
 */

import vm from 'node:vm'
import type {
  WorkflowAgentOptions,
  WorkflowAgentRecord,
  WorkflowEngineOptions,
  WorkflowFailureKind,
  WorkflowHooks,
  WorkflowLog,
  WorkflowOutcome,
  WorkflowPhase,
} from './types.ts'

/** 默认整体超时。 */
export const DEFAULT_WORKFLOW_TIMEOUT_MS = 120_000

/** 默认脚本长度上限（字符）。 */
export const DEFAULT_WORKFLOW_MAX_SCRIPT_CHARS = 20_000

/** 标签最长字符数。 */
const LABEL_CHARS = 80

/**
 * 把错误压成一行文本。
 * @param error - 捕获值。
 * @returns 文本。
 */
function messageOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message
  }
  return String(error)
}

/**
 * 判断 vm 的同步超时错误。
 * @param error - 捕获值。
 * @returns 是否超时。
 */
function isTimeoutError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const record = error as { readonly code?: unknown; readonly message?: unknown }
  return record.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
    || (typeof record.message === 'string' && /timed out/i.test(record.message))
}

/**
 * 默认显示标签：prompt 压成一行并截断。
 * @param prompt - 任务文本。
 * @returns 标签。
 */
function defaultLabel(prompt: string): string {
  const text = prompt.replace(/\s+/g, ' ').trim()
  return text.length <= LABEL_CHARS ? text : `${text.slice(0, LABEL_CHARS)}…`
}

/**
 * 1-based 调用记录。
 */
interface MutableAgentRecord {
  index: number
  prompt: string
  label?: string
  provider?: string
  result?: string
  error?: string
  startedAt: number
  endedAt?: number
}

/**
 * 校验并规范化 agent() 选项。
 * @param prompt - prompt。
 * @param options - 原始选项。
 * @returns 规范化选项。
 */
function agentOptions(prompt: unknown, options: unknown): { readonly prompt: string; readonly options: WorkflowAgentOptions } {
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    throw new Error('agent() prompt must be a non-empty string')
  }
  if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) {
    throw new Error('agent() options must be an object')
  }
  const raw = (options ?? {}) as Record<string, unknown>
  const unknown = Object.keys(raw).filter((key) => key !== 'label' && key !== 'provider')
  if (unknown.length > 0) throw new Error(`agent() options has unknown field "${unknown[0]}"`)
  if (raw.label !== undefined && (typeof raw.label !== 'string' || raw.label.trim() === '')) {
    throw new Error('agent() label must be a non-empty string')
  }
  if (raw.provider !== undefined && (typeof raw.provider !== 'string' || raw.provider.trim() === '')) {
    throw new Error('agent() provider must be a non-empty string')
  }
  return {
    prompt,
    options: {
      label: typeof raw.label === 'string' ? raw.label.trim() : defaultLabel(prompt),
      ...(typeof raw.provider === 'string' ? { provider: raw.provider.trim() } : {}),
    },
  }
}

/**
 * 运行 workflow 脚本。
 *
 * 不抛异常：脚本错误、超时、非法返回值都折成 `ok: false` 的结果，并保留已经完成
 * 的 subagent 记录、phase 与 log，交给工具层呈现。
 * @param script - 脚本体（纯 JS，顶层 await，最后 `return` JSON 值）。
 * @param hooks - 真实 subagent 与进度实现。
 * @param options - 超时与长度上限。
 * @returns 运行结果。
 */
export async function runWorkflowScript(
  script: string,
  hooks: WorkflowHooks,
  options: WorkflowEngineOptions = {},
): Promise<WorkflowOutcome> {
  const startedAt = Date.now()
  const timeoutMs = options.timeoutMs ?? DEFAULT_WORKFLOW_TIMEOUT_MS
  const maxScriptLength = options.maxScriptLength ?? DEFAULT_WORKFLOW_MAX_SCRIPT_CHARS
  const agents: MutableAgentRecord[] = []
  const phases: WorkflowPhase[] = []
  const logs: WorkflowLog[] = []
  const controller = new AbortController()
  let timedOut = false

  /**
   * 失败结果：快照当前进度。
   * @param error - 原因。
   * @param errorKind - 失败类型。
   * @returns 结果。
   */
  const failure = (error: string, errorKind: WorkflowFailureKind): WorkflowOutcome => ({
    ok: false,
    error,
    errorKind,
    agents: [...agents] as readonly WorkflowAgentRecord[],
    phases: [...phases],
    logs: [...logs],
    durationMs: Date.now() - startedAt,
  })

  if (typeof script !== 'string' || script.trim() === '') {
    return failure('workflow script must be a non-empty string', 'invalid-script')
  }
  if (script.length > maxScriptLength) {
    return failure(`workflow script is ${script.length} characters; limit is ${maxScriptLength}`, 'invalid-script')
  }

  /**
   * 启动一个 subagent 并记录；失败先记录再 reject。
   * @param prompt - 任务文本。
   * @param rawOptions - 标签/provider。
   * @returns 子 agent 最终文本。
   */
  const runAgent = async (prompt: unknown, rawOptions: unknown): Promise<string> => {
    if (timedOut || controller.signal.aborted) throw new Error('workflow timed out before agent() started')
    const normalized = agentOptions(prompt, rawOptions)
    const record: MutableAgentRecord = {
      index: agents.length + 1,
      prompt: normalized.prompt,
      ...(normalized.options.label === undefined ? {} : { label: normalized.options.label }),
      ...(normalized.options.provider === undefined ? {} : { provider: normalized.options.provider }),
      startedAt: Date.now(),
    }
    agents.push(record)
    try {
      const result = await hooks.runAgent(normalized.prompt, normalized.options, controller.signal)
      record.result = result
      record.endedAt = Date.now()
      return result
    } catch (error) {
      record.error = messageOf(error)
      record.endedAt = Date.now()
      throw new Error(`agent "${record.label ?? record.index}" failed: ${record.error}`)
    }
  }

  /**
   * 并发执行一组 thunk。
   * @param thunks - 无参函数数组。
   * @returns 结果数组（顺序与入参一致）。
   */
  const parallel = async (thunks: unknown): Promise<unknown[]> => {
    if (!Array.isArray(thunks) || thunks.some((thunk) => typeof thunk !== 'function')) {
      throw new Error('parallel() expects an array of functions')
    }
    return await Promise.all((thunks as Array<() => unknown>).map((thunk) => thunk()))
  }

  /**
   * 每个 item 顺序过 stages，不同 item 并发。
   * @param items - 输入项数组。
   * @param stages - 依次执行的函数。
   * @returns 每个 item 的最终值。
   */
  const pipeline = async (items: unknown, ...stages: unknown[]): Promise<unknown[]> => {
    if (!Array.isArray(items)) throw new Error('pipeline() expects an array as the first argument')
    if (stages.length === 0 || stages.some((stage) => typeof stage !== 'function')) {
      throw new Error('pipeline() expects at least one stage function')
    }
    return await Promise.all(items.map(async (item, index) => {
      let value: unknown = item
      for (const stage of stages as Array<(previous: unknown, item: unknown, index: number) => unknown>) {
        value = await stage(value, item, index)
      }
      return value
    }))
  }

  /**
   * 记录一个阶段。
   * @param name - 阶段名。
   */
  const phase = (name: unknown): void => {
    if (typeof name !== 'string' || name.trim() === '') throw new Error('phase() name must be a non-empty string')
    phases.push({ name: name.trim(), at: Date.now() })
  }

  /**
   * 记录一条日志。
   * @param message - 日志文本。
   */
  const log = (message: unknown): void => {
    if (typeof message !== 'string' || message.trim() === '') throw new Error('log() message must be a non-empty string')
    logs.push({ message: message.trim(), at: Date.now() })
  }

  const sandbox = vm.createContext(
    { agent: runAgent, parallel, pipeline, phase, log },
    { codeGeneration: { strings: false, wasm: false } },
  )
  let scriptPromise: Promise<unknown>
  try {
    const compiled = new vm.Script(`(async () => {\n${script}\n})()`, { filename: 'workflow.js' })
    scriptPromise = compiled.runInContext(sandbox, { timeout: timeoutMs }) as Promise<unknown>
  } catch (error) {
    if (isTimeoutError(error)) {
      timedOut = true
      controller.abort()
      return failure(`workflow timed out after ${timeoutMs}ms`, 'timeout')
    }
    return failure(messageOf(error), 'invalid-script')
  }
  // 超时后脚本 Promise 可能继续 reject；提前挂 catch 避免未处理拒绝（race 仍会看到）。
  scriptPromise.catch(() => {})

  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
      reject(new Error(`workflow timed out after ${timeoutMs}ms`))
    }, timeoutMs)
  })
  let value: unknown
  try {
    value = await Promise.race([scriptPromise, timeout])
  } catch (error) {
    if (timedOut || isTimeoutError(error)) {
      return failure(`workflow timed out after ${timeoutMs}ms`, 'timeout')
    }
    return failure(messageOf(error), 'script')
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }

  const result = value === undefined ? null : value
  let serialized: string | undefined
  try {
    serialized = JSON.stringify(result)
  } catch (error) {
    return failure(`workflow result is not JSON-serializable: ${messageOf(error)}`, 'invalid-result')
  }
  if (serialized === undefined) {
    return failure('workflow result is not JSON-serializable (undefined, function or symbol)', 'invalid-result')
  }
  // 跨 vm realm 的对象原型与宿主不同；统一走一遍 JSON 解析，既保证可序列化也避免
  // deepEqual/`instanceof` 在宿主角落里出现跨 realm 假阴性。
  const normalized = JSON.parse(serialized) as unknown
  return {
    ok: true,
    result: normalized,
    agents: [...agents] as readonly WorkflowAgentRecord[],
    phases: [...phases],
    logs: [...logs],
    durationMs: Date.now() - startedAt,
  }
}
