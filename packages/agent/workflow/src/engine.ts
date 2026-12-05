/**
 * Workflow 进程级运行时：脚本在独立子进程里执行，宿主只经受限 RPC 提供
 * `agent()/parallel()/pipeline()/phase()/log()`。
 *
 * 相比宿主内 vm，这里多出三层硬约束：
 * 1. 进程边界——超时、取消或脚本失控时 kill 的是子进程，宿主的 Promise 一定会有终态；
 * 2. 请求边界——所有 agent 调用都由宿主执行并用信号量控制并发，总量与 item 数在上限处直接拒绝；
 * 3. 能力边界——子进程只认识五个脚本能力，RPC 只认三种请求，脚本拿不到宿主对象。
 *
 * 子进程里的 vm 仍然只防全局泄漏（没有 require/process/fs/网络），不是安全边界；
 * 真正的授权在工具层审批。进程 kill 也不等于 OS 沙箱：子进程与宿主同用户同权限。
 *
 * @module @new-harness/workflow/engine
 */

import { fork, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { WorkflowChildMessage, WorkflowHostMessage, WorkflowRuntimeCaps } from './protocol.ts'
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

/** 默认并发 agent 上限。 */
export const DEFAULT_WORKFLOW_MAX_CONCURRENT_AGENTS = 8

/** 默认单次运行 agent 总量上限。 */
export const DEFAULT_WORKFLOW_MAX_TOTAL_AGENTS = 32

/** 默认单次 `parallel()` / `pipeline()` 的 item 数上限。 */
export const DEFAULT_WORKFLOW_MAX_PARALLEL_ITEMS = 64

/** 默认同步初始片超时。 */
export const DEFAULT_WORKFLOW_SYNC_SLICE_TIMEOUT_MS = 5_000

/** 子进程入口；fork 时继承父进程的 TS loader（仓库里所有入口都由 tsx 启动）。 */
const CHILD_ENTRY = fileURLToPath(new URL('./child.ts', import.meta.url))

/** 标签最长字符数。 */
const LABEL_CHARS = 80

/** 崩溃时保留的 stderr 尾部长度。 */
const STDERR_TAIL_CHARS = 2_000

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
 * 把超时/取消等“宿主侧强制结束”的原因写进未完成的 agent 记录。
 * @param error - 结束原因。
 * @param errorKind - 失败类型。
 * @returns 失败包络。
 */
function failureOf(
  error: string,
  errorKind: WorkflowFailureKind,
  startedAt: number,
  agents: readonly WorkflowAgentRecord[],
  phases: readonly WorkflowPhase[],
  logs: readonly WorkflowLog[],
): WorkflowOutcome {
  return {
    ok: false,
    error,
    errorKind,
    agents: [...agents],
    phases: [...phases],
    logs: [...logs],
    durationMs: Date.now() - startedAt,
  }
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
 * 1-based 调用记录（内部可变形态）。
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
 * 排队等待并发槽位的 agent 请求。
 */
interface QueuedAgent {
  /** 子进程请求 id。 */
  id: number
  /** 已校验的 prompt。 */
  prompt: string
  /** 已校验的选项。 */
  options: WorkflowAgentOptions
}

/**
 * 校验并规范化 agent() 参数；宿主是最终权威，子进程只做转发前的粗检。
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
 * 把选项里的上限折算成正整数；非法或缺失时用默认值。
 * @param value - 调用方给的值。
 * @param fallback - 默认值。
 * @returns 生效值。
 */
function positiveInteger(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback
}

/**
 * 运行 workflow 脚本。
 *
 * 不抛异常：脚本错误、超时、取消、子进程崩溃都折成 `ok: false` 的结果，并保留
 * 已经开始的 subagent 记录、phase 与 log，交给工具层呈现。函数返回时子进程一定
 * 已被 kill 或已经退出，不会留下挂起 Promise 或孤儿进程。
 * @param script - 脚本体（纯 JS，顶层 await，最后 `return` JSON 值）。
 * @param hooks - 真实 subagent 实现；调用发生在宿主进程。
 * @param options - 超时、长度与并发/总量/item 上限、取消信号。
 * @returns 运行结果。
 */
export async function runWorkflowScript(
  script: string,
  hooks: WorkflowHooks,
  options: WorkflowEngineOptions = {},
): Promise<WorkflowOutcome> {
  const startedAt = Date.now()
  const timeoutMs = positiveInteger(options.timeoutMs, DEFAULT_WORKFLOW_TIMEOUT_MS)
  const maxScriptLength = positiveInteger(options.maxScriptLength, DEFAULT_WORKFLOW_MAX_SCRIPT_CHARS)
  const caps: WorkflowRuntimeCaps = {
    timeoutMs,
    syncSliceTimeoutMs: positiveInteger(options.syncSliceTimeoutMs, DEFAULT_WORKFLOW_SYNC_SLICE_TIMEOUT_MS),
    maxConcurrentAgents: positiveInteger(options.maxConcurrentAgents, DEFAULT_WORKFLOW_MAX_CONCURRENT_AGENTS),
    maxTotalAgents: positiveInteger(options.maxTotalAgents, DEFAULT_WORKFLOW_MAX_TOTAL_AGENTS),
    maxParallelItems: positiveInteger(options.maxParallelItems, DEFAULT_WORKFLOW_MAX_PARALLEL_ITEMS),
  }

  if (typeof script !== 'string' || script.trim() === '') {
    return failureOf('workflow script must be a non-empty string', 'invalid-script', startedAt, [], [], [])
  }
  if (script.length > maxScriptLength) {
    return failureOf(`workflow script is ${script.length} characters; limit is ${maxScriptLength}`, 'invalid-script', startedAt, [], [], [])
  }
  if (options.signal?.aborted === true) {
    return failureOf('workflow cancelled', 'cancelled', startedAt, [], [], [])
  }

  return await new Promise<WorkflowOutcome>((resolve) => {
    const agents: MutableAgentRecord[] = []
    const phases: WorkflowPhase[] = []
    const logs: WorkflowLog[] = []
    const queue: QueuedAgent[] = []
    const controller = new AbortController()
    let child: ChildProcess | undefined
    let timer: NodeJS.Timeout | undefined
    let stderrTail = ''
    let settled = false
    let closed = false
    let active = 0
    let accepted = 0
    let resolveOutcome: (outcome: WorkflowOutcome) => void = resolve

    /** 当前快照；失败与成功都只交拷贝，调用方改不到内部记录。 */
    const snapshotAgents = (): readonly WorkflowAgentRecord[] => agents.map((record) => ({ ...record })) as readonly WorkflowAgentRecord[]

    /**
     * 给还没结束的 agent 记录补一个终止原因；已结束的保持原样。
     * @param reason - 终止原因。
     */
    const markPending = (reason: string): void => {
      for (const record of agents) {
        if (record.endedAt !== undefined) continue
        record.endedAt = Date.now()
        record.error ??= reason
      }
    }

    /**
     * 停掉一切宿主侧资源：计时器、排队、取消信号、子进程。
     */
    const terminate = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      closed = true
      queue.length = 0
      controller.abort()
      if (options.signal !== undefined) options.signal.removeEventListener('abort', onExternalAbort)
      if (child !== undefined && child.exitCode === null && child.signalCode === null) {
        try {
          // kill 是硬约束：脚本自己的挂起 Promise 无法被 await 掉，只能连进程一起结束。
          child.kill('SIGKILL')
        } catch {
          // 进程可能刚好自己退出了。
        }
      }
    }

    /**
     * 结束为失败；先补记录再 kill，保证返回的 partial 结果可解释。
     * @param error - 可读原因。
     * @param errorKind - 失败类型。
     */
    const settleFailure = (error: string, errorKind: WorkflowFailureKind): void => {
      if (settled) return
      settled = true
      markPending(`workflow run ended before the agent finished (${errorKind})`)
      terminate()
      resolveOutcome(failureOf(error, errorKind, startedAt, snapshotAgents(), phases, logs))
    }

    /**
     * 结束为成功。
     * @param valueJson - 子进程校验过的 JSON 文本。
     */
    const settleSuccess = (valueJson: string): void => {
      if (settled) return
      let result: unknown
      try {
        result = JSON.parse(valueJson)
      } catch {
        settleFailure('workflow runtime returned an invalid result payload', 'crash')
        return
      }
      settled = true
      // 脚本可能 return 之后仍有未完成的 agent；成功也要中断它们，不能留下后台工作。
      markPending('workflow run ended before the agent finished')
      terminate()
      resolveOutcome({
        ok: true,
        result,
        agents: snapshotAgents(),
        phases: [...phases],
        logs: [...logs],
        durationMs: Date.now() - startedAt,
      })
    }

    /**
     * 回复一个 RPC；子进程已经断开时静默丢弃。
     * @param id - 请求 id。
     * @param payload - 成功值或错误文本。
     */
    const respond = (id: number, payload: { readonly ok: true; readonly value: string | null } | { readonly ok: false; readonly error: string }): void => {
      if (child === undefined || child.connected !== true) return
      try {
        child.send({ t: 'response', id, ...payload } as WorkflowHostMessage)
      } catch {
        // 通道已关闭，脚本已经无从接收。
      }
    }

    /**
     * 真正启动一个 agent：建记录、调 hook、回 RPC、释放并发槽。
     * @param job - 排到槽位的请求。
     */
    const startAgent = async (job: QueuedAgent): Promise<void> => {
      const record: MutableAgentRecord = {
        index: agents.length + 1,
        prompt: job.prompt,
        ...(job.options.label === undefined ? {} : { label: job.options.label }),
        ...(job.options.provider === undefined ? {} : { provider: job.options.provider }),
        startedAt: Date.now(),
      }
      agents.push(record)
      try {
        const runner = hooks.runAgent
        if (typeof runner !== 'function') throw new Error('hooks.runAgent is not a function')
        const result = await runner.call(hooks, job.prompt, job.options, controller.signal)
        if (typeof result !== 'string') throw new Error('hooks.runAgent must resolve to a string')
        record.result = result
        record.endedAt = Date.now()
        respond(job.id, { ok: true, value: result })
      } catch (error) {
        const reason = messageOf(error)
        record.error = reason
        record.endedAt = Date.now()
        respond(job.id, { ok: false, error: `agent "${record.label ?? record.index}" failed: ${reason}` })
      } finally {
        active -= 1
        pump()
      }
    }

    /**
     * 在并发上限内把排队请求放出去。
     */
    const pump = (): void => {
      while (!closed && active < caps.maxConcurrentAgents && queue.length > 0) {
        const job = queue.shift()
        if (job === undefined) break
        active += 1
        void startAgent(job)
      }
    }

    /**
     * 处理子进程请求：agent 走信号量，parallel/pipeline 只校验 item 数。
     * @param message - 子进程请求。
     */
    const onRequest = (message: Extract<WorkflowChildMessage, { t: 'request' }>): void => {
      if (message.method === 'agent') {
        let normalized: { readonly prompt: string; readonly options: WorkflowAgentOptions }
        try {
          normalized = agentOptions(message.prompt, message.options)
        } catch (error) {
          respond(message.id, { ok: false, error: messageOf(error) })
          return
        }
        if (accepted >= caps.maxTotalAgents) {
          respond(message.id, {
            ok: false,
            error: `workflow agent limit exceeded: at most ${caps.maxTotalAgents} agents per workflow run`,
          })
          return
        }
        accepted += 1
        queue.push({ id: message.id, prompt: normalized.prompt, options: normalized.options })
        pump()
        return
      }
      if (typeof message.items !== 'number' || !Number.isInteger(message.items) || message.items < 0) {
        respond(message.id, { ok: false, error: 'workflow runtime sent an invalid item count' })
        return
      }
      if (message.items > caps.maxParallelItems) {
        respond(message.id, {
          ok: false,
          error: `${message.method}() accepts at most ${caps.maxParallelItems} items per call (got ${message.items})`,
        })
        return
      }
      respond(message.id, { ok: true, value: null })
    }

    /**
     * 处理子进程事件与终态。
     * @param raw - IPC 消息。
     */
    const onMessage = (raw: unknown): void => {
      if (settled || raw === null || typeof raw !== 'object') return
      const message = raw as WorkflowChildMessage
      if (message.t === 'request') {
        onRequest(message)
        return
      }
      if (message.t === 'phase') {
        if (typeof message.name === 'string' && message.name.trim() !== '') {
          phases.push({ name: message.name.trim(), at: Date.now() })
        }
        return
      }
      if (message.t === 'log') {
        if (typeof message.message === 'string' && message.message.trim() !== '') {
          logs.push({ message: message.message.trim(), at: Date.now() })
        }
        return
      }
      if (message.t === 'done') {
        if (typeof message.valueJson === 'string') settleSuccess(message.valueJson)
        else settleFailure('workflow runtime sent an invalid result payload', 'crash')
        return
      }
      if (message.t === 'failed') {
        settleFailure(typeof message.error === 'string' ? message.error : 'workflow script failed', message.errorKind ?? 'script')
      }
    }

    /**
     * 外部取消信号。
     */
    function onExternalAbort(): void {
      settleFailure('workflow cancelled', 'cancelled')
    }

    try {
      const hasTypeScriptLoader = process.execArgv.some((arg) => arg.includes('tsx'))
      child = fork(CHILD_ENTRY, [], {
        // stdout 不接：脚本上下文里没有 console；stderr 留作崩溃诊断。
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        // 仓库所有入口都由 tsx 启动时会自动继承 loader；纯 node 场景补一次显式加载。
        ...(hasTypeScriptLoader ? {} : { execArgv: ['--import', 'tsx'] }),
      })
    } catch (error) {
      settleFailure(`workflow runtime failed to start: ${messageOf(error)}`, 'crash')
      return
    }

    const runtime = child
    runtime.stderr?.on('data', (chunk: Buffer | string) => {
      stderrTail = (stderrTail + String(chunk)).slice(-STDERR_TAIL_CHARS)
    })
    runtime.on('message', onMessage)
    runtime.on('error', (error) => {
      settleFailure(`workflow runtime failed: ${messageOf(error)}`, 'crash')
    })
    runtime.on('exit', (code, signal) => {
      if (settled) return
      const detail = signal ?? `code ${code}`
      const stderr = stderrTail.trim()
      settleFailure(`workflow runtime exited unexpectedly (${detail})${stderr === '' ? '' : `: ${stderr.slice(-1_000)}`}`, 'crash')
    })

    // 整体超时从 fork 起算：启动慢也计入，避免“运行时就绪前无限等”。
    timer = setTimeout(() => {
      settleFailure(`workflow timed out after ${caps.timeoutMs}ms`, 'timeout')
    }, caps.timeoutMs)

    if (options.signal !== undefined) {
      options.signal.addEventListener('abort', onExternalAbort, { once: true })
      // 信号可能在 fork 与挂监听之间已经触发；AbortSignal 不会补发，这里补一次。
      if (options.signal.aborted) onExternalAbort()
    }
    if (runtime.pid !== undefined) options.onRuntimeStart?.(runtime.pid)

    try {
      runtime.send({ t: 'start', script, caps } satisfies WorkflowHostMessage, (error) => {
        if (error !== null && error !== undefined) settleFailure(`workflow runtime channel failed: ${messageOf(error)}`, 'crash')
      })
    } catch (error) {
      settleFailure(`workflow runtime channel failed: ${messageOf(error)}`, 'crash')
    }
  })
}
