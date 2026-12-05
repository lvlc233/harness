/**
 * Workflow 脚本子进程入口：由 engine.ts 用 `fork()` 启动，只跑用户脚本与受限 RPC
 * 客户端，不把宿主的 subagent / 审批对象带进来。
 *
 * 隔离面：脚本在只有 `agent/parallel/pipeline/phase/log` 的 vm context 里执行，
 * 看不到 `require`/`process`/`fs`/`fetch`，动态代码生成被关闭；宿主只按协议回复
 * 受限请求，超时或取消时整进程被 kill。vm 仍然不是安全边界（子进程与宿主同用户、
 * 同权限），真正的授权在工具层的审批。
 *
 * @module @new-harness/workflow/child
 */

import vm from 'node:vm'
import type { WorkflowChildMessage, WorkflowHostMessage, WorkflowRuntimeCaps } from './protocol.ts'

/** 一个等待宿主回应的 RPC。 */
interface PendingRequest {
  /** 成功回调。 */
  resolve(value: unknown): void
  /** 失败回调。 */
  reject(error: Error): void
}

/** 未回应 RPC 的 id → 等待者。 */
const pending = new Map<number, PendingRequest>()

/** 下一个 RPC id。 */
let nextId = 1

/** 终态是否已经发出；发出后不再接受新的 RPC。 */
let finished = false

/** 运行上限；收到 start 之前为空。 */
let caps: WorkflowRuntimeCaps | undefined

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
 * 向宿主发一条消息；通道已断开时返回 false，不抛出。
 * @param message - 子进程消息。
 * @returns 是否成功入队。
 */
function send(message: WorkflowChildMessage): boolean {
  if (!process.connected) return false
  try {
    process.send?.(message)
    return true
  } catch {
    return false
  }
}

/**
 * 发一个受限 RPC 并等宿主回应。
 * @param request - 已带 id 的请求。
 * @returns 宿主的返回值。
 */
function rpc(request: WorkflowAgentRpcRequest): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!process.connected || finished) {
      reject(new Error('workflow runtime lost the host channel'))
      return
    }
    pending.set(request.id, { resolve, reject })
    if (!send(request)) {
      pending.delete(request.id)
      reject(new Error('workflow runtime lost the host channel'))
    }
  })
}

/** `rpc()` 接受的请求形状（子进程侧省略未校验字段的类型收紧）。 */
type WorkflowAgentRpcRequest = Extract<WorkflowChildMessage, { t: 'request' }>

/**
 * `agent()`：转发给宿主启动 subagent，失败时由宿主给出可读原因。
 * @param prompt - 任务文本。
 * @param options - 标签/provider。
 * @returns 子 agent 最终文本。
 */
async function agent(prompt: unknown, options?: unknown): Promise<string> {
  const value = await rpc({
    t: 'request',
    id: nextId++,
    method: 'agent',
    prompt,
    ...(options === undefined ? {} : { options }),
  })
  if (typeof value !== 'string') throw new Error('workflow runtime returned a non-string agent result')
  return value
}

/**
 * `parallel()`：先向宿主校验 item 数上限，再并发执行全部 thunk。
 * @param thunks - 无参函数数组。
 * @returns 结果数组（顺序与入参一致）。
 */
async function parallel(thunks: unknown): Promise<unknown[]> {
  if (!Array.isArray(thunks) || thunks.some((thunk) => typeof thunk !== 'function')) {
    throw new Error('parallel() expects an array of functions')
  }
  await rpc({ t: 'request', id: nextId++, method: 'parallel', items: thunks.length })
  return await Promise.all((thunks as Array<() => unknown>).map((thunk) => thunk()))
}

/**
 * `pipeline()`：先向宿主校验 item 数上限，再让每个 item 顺序过 stages。
 * @param items - 输入项数组。
 * @param stages - 依次执行的函数。
 * @returns 每个 item 的最终值。
 */
async function pipeline(items: unknown, ...stages: unknown[]): Promise<unknown[]> {
  if (!Array.isArray(items)) throw new Error('pipeline() expects an array as the first argument')
  if (stages.length === 0 || stages.some((stage) => typeof stage !== 'function')) {
    throw new Error('pipeline() expects at least one stage function')
  }
  await rpc({ t: 'request', id: nextId++, method: 'pipeline', items: items.length })
  return await Promise.all((items as unknown[]).map(async (item, index) => {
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
function phase(name: unknown): void {
  if (typeof name !== 'string' || name.trim() === '') throw new Error('phase() name must be a non-empty string')
  send({ t: 'phase', name: name.trim() })
}

/**
 * 记录一条日志。
 * @param message - 日志文本。
 */
function log(message: unknown): void {
  if (typeof message !== 'string' || message.trim() === '') throw new Error('log() message must be a non-empty string')
  send({ t: 'log', message: message.trim() })
}

/**
 * 判断 vm 的同步超时错误。
 * @param error - 捕获值。
 * @returns 是否同步片超时。
 */
function isTimeoutError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const record = error as { readonly code?: unknown; readonly message?: unknown }
  return record.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
    || (typeof record.message === 'string' && /timed out/i.test(record.message))
}

/**
 * 发终态并退出：脚本留下的挂起 Promise 不允许拖住进程。
 * @param message - done 或 failed。
 */
function finish(message: WorkflowChildMessage): void {
  if (finished) return
  finished = true
  send(message)
  // 给 IPC 一点写出时间；宿主收到终态后也会 kill 本进程，所以这里只做兜底。
  setTimeout(() => process.exit(0), 25)
}

/**
 * 发出失败终态。
 * @param error - 可读原因。
 * @param errorKind - 失败类型。
 */
function finishFailure(error: string, errorKind: 'script' | 'timeout' | 'invalid-script' | 'invalid-result'): void {
  finish({ t: 'failed', error, errorKind })
}

/**
 * 在 vm context 里执行脚本并把终态送回宿主。
 * @param script - 脚本体。
 */
function execute(script: string): void {
  const limits = caps
  if (limits === undefined) return
  const sandbox = vm.createContext(
    { agent, parallel, pipeline, phase, log },
    { codeGeneration: { strings: false, wasm: false } },
  )
  let scriptPromise: Promise<unknown>
  try {
    const compiled = new vm.Script(`(async () => {\n${script}\n})()`, { filename: 'workflow.js' })
    // 同步初始片：死循环在这里被 vm 的 timeout 打断；跨过第一个 await 之后只能靠宿主 kill。
    scriptPromise = compiled.runInContext(sandbox, { timeout: limits.syncSliceTimeoutMs }) as Promise<unknown>
  } catch (error) {
    if (isTimeoutError(error)) {
      finishFailure(`workflow script did not yield within ${limits.syncSliceTimeoutMs}ms (synchronous slice limit)`, 'timeout')
      return
    }
    finishFailure(messageOf(error), 'invalid-script')
    return
  }
  // 终态之后脚本 Promise 仍可能 reject；提前挂 catch，避免未处理拒绝把运行时打成崩溃。
  scriptPromise.catch(() => {})
  scriptPromise.then((value) => {
    if (finished) return
    const normalized = value === undefined ? null : value
    let serialized: string | undefined
    try {
      serialized = JSON.stringify(normalized)
    } catch (error) {
      finishFailure(`workflow result is not JSON-serializable: ${messageOf(error)}`, 'invalid-result')
      return
    }
    if (serialized === undefined) {
      finishFailure('workflow result is not JSON-serializable (undefined, function or symbol)', 'invalid-result')
      return
    }
    finish({ t: 'done', valueJson: serialized })
  }, (error) => {
    if (finished) return
    if (isTimeoutError(error)) {
      finishFailure(`workflow script did not yield within ${limits.syncSliceTimeoutMs}ms (synchronous slice limit)`, 'timeout')
      return
    }
    finishFailure(messageOf(error), 'script')
  })
}

process.on('message', (raw: unknown) => {
  if (raw === null || typeof raw !== 'object') return
  const message = raw as WorkflowHostMessage
  if (message.t === 'start') {
    if (caps !== undefined) return
    caps = message.caps
    execute(message.script)
    return
  }
  if (message.t !== 'response') return
  const waiter = pending.get(message.id)
  if (waiter === undefined) return
  pending.delete(message.id)
  if (message.ok) waiter.resolve(message.value)
  else waiter.reject(new Error(message.error))
})

// 宿主消失就退出，不留孤儿进程。
process.on('disconnect', () => process.exit(0))

// 脚本里 fire-and-forget 的拒绝不应让运行时直接崩溃；被 await 的失败仍照常向上传播。
process.on('unhandledRejection', () => {})
