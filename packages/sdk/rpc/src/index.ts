/**
 * JSON-RPC 2.0 stdio server：把 `createHarness` 的一次轮次暴露成 NDJSON 协议。
 *
 * 传输是 stdio 上的行协议：每行一条 JSON-RPC 2.0 消息，stdout 只写协议，日志与
 * 诊断一律走 stderr。服务端不复制组装逻辑——harness、会话、工具与持久化都来自
 * `@new-harness/base`；这里只做三件事：把 `run` 翻译成 `agent.send()` +
 * `whenIdle()`，把 `loop/delta` / `record/append` / `agent/error` 翻译成 `event`
 * 通知，以及保证 `shutdown` 与 stdin EOF 都会释放 harness。
 *
 * 同一时刻只允许一个 `run`：并发请求拿到固定错误码 `-32001`，而不是排队或串进
 * 同一条会话。`cancel` 中止当前轮，被中止的 run 返回 `{ cancelled: true }`，
 * 之后可以继续下一个 run。没有交互 UI，所以审批缺省拒绝（调用方可以经
 * `harnessOptions.approve` 放行）；`ask_user` 不注册。
 *
 * `shutdown` 与 stdin EOF 都停止读取并释放 harness：`shutdown` 先回 `{ ok: true }`
 * 再关闭输出，EOF 没有响应。两者之后到达的请求不会被读取，也不会被应答。
 *
 * @module @new-harness/sdk-rpc
 */

import { StringDecoder } from 'node:string_decoder'
import { createHarness } from '@new-harness/base'
import type { Harness, HarnessOptions } from '@new-harness/base'

/**
 * JSON-RPC 错误码；README 的协议表按这份实现断言。
 *
 * 标准码来自 JSON-RPC 2.0；`-32000` 到 `-32002` 是实现自定义的服务端错误。
 */
export const RPC_ERROR_CODES = Object.freeze({
  /** 这一行不是合法 JSON；响应的 `id` 为 `null`。 */
  parseError: -32700,
  /** 不是 JSON-RPC 2.0 请求对象、`jsonrpc` 不是 `"2.0"`，或缺少 `method`。 */
  invalidRequest: -32600,
  /** 方法不存在。 */
  methodNotFound: -32601,
  /** 参数缺失或形状不对。 */
  invalidParams: -32602,
  /** `run` 执行失败：模型、工具或持久化抛错。 */
  runFailed: -32000,
  /** 已有 run 在执行；同一时刻只允许一个。 */
  runInProgress: -32001,
} as const)

/** 一条消息的 JSON-RPC id；按 2.0 允许字符串、数字或 `null`。 */
type RpcId = string | number | null

/**
 * 服务端写入协议消息的最小出口。
 *
 * `process.stdout` 与测试里的 `PassThrough` 都满足它；包内不直接引用
 * `process.stdio`。
 */
export interface RpcOutput {
  /**
   * 写出一行协议文本。
   * @param chunk - 含结尾换行的单条 JSON。
   * @returns 底层写入的返回值，原样透出。
   */
  write(chunk: string): unknown
  /** 关闭输出；`shutdown` 与 EOF 之后都会调用一次。 */
  end?(): void
}

/** 服务端读取请求的输入流；Node 可读流（含 `process.stdin`）都满足。 */
export interface RpcInput extends AsyncIterable<string | Uint8Array> {
  /** 释放时调用，用来停止继续读取；可省略。 */
  destroy?(): void
}

/** `event` 通知的参数；每个 run 只会在自己的生命周期里收到这些。 */
export type RpcEvent =
  /** 模型流式吐出的正文增量。 */
  | { readonly type: 'delta'; readonly text: string }
  /** 本步请求了一个工具；参数只给工具名。 */
  | { readonly type: 'tool'; readonly name: string }
  /** 工具执行完；`content` 是交给模型的文本。 */
  | { readonly type: 'tool-result'; readonly content: string; readonly isError: boolean }
  /** 本 run 失败；随后响应是 `-32000`。取消的 run 不发这个事件。 */
  | { readonly type: 'error'; readonly message: string }
  /** 本 run 成功收尾；随后响应带最终文本。 */
  | { readonly type: 'done' }

/** `createRpcServer()` 的选项。 */
export interface RpcServerOptions {
  /** 请求输入流，例如 `process.stdin` 或测试里的 `PassThrough`。 */
  readonly input: RpcInput
  /** 协议输出流，例如 `process.stdout` 或测试里的 `PassThrough`。 */
  readonly output: RpcOutput
  /** 透传给 `createHarness()` 的选项：home、cwd、profile、session、llmFactory 等。 */
  readonly harnessOptions?: HarnessOptions
  /**
   * 测试或嵌入方替换 harness 工厂；缺省 `createHarness`。
   *
   * 用它可以在拿到 harness 后声明脚本化工具，或在 `dispose` 上挂断言。
   * @param options - 已合并缺省审批的 harness 选项。
   * @returns 装好的 harness。
   */
  readonly buildHarness?: (options: HarnessOptions) => Promise<Harness>
}

/** 一个已启动的 JSON-RPC stdio server。 */
export interface RpcServer {
  /** 本次连接使用的会话 id。 */
  readonly sessionId: string
  /** harness home。 */
  readonly home: string
  /** 服务端释放 harness 并关闭输出后 resolve；释放失败时 reject。 */
  readonly closed: Promise<void>
  /**
   * 停止读取、释放 harness 并关闭输出；幂等。
   * @returns 释放完成后 fulfilled；`harness.dispose()` 的失败会在此 reject。
   */
  dispose(): Promise<void>
}

/** 一次在飞 run 的状态；同一时刻最多一个。 */
interface ActiveRun {
  /** `cancel` 是否在本次 run 期间被请求过。 */
  cancelRequested: boolean
  /** `agent/error` 是否已经作为 `error` 通知发过，避免响应前再重复一次。 */
  errorNotified: boolean
}

/** 请求 id 包装；`id` 为 undefined 表示这是通知，不该回任何消息。 */
interface RequestMeta {
  /** 客户端给的 id；通知为 undefined。 */
  readonly id: RpcId | undefined
}

/**
 * 把任意捕获值压成一行文本。
 * @param error - 捕获到的值。
 * @returns 可直接写进协议或日志的文本。
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 把 JSON 值收窄成普通对象（非 null、非数组）。
 * @param value - 待判断的值。
 * @returns 是普通对象时原样返回，否则 undefined。
 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/**
 * 把 `RpcEvent` 包装成冻结的 `event` 通知对象。
 * @param event - 事件内容。
 * @returns 一起写出的通知。
 */
function eventNotification(event: RpcEvent): unknown {
  return { jsonrpc: '2.0', method: 'event', params: Object.freeze(event) }
}

/**
 * 创建并启动 server；harness 在返回前已经装好。
 *
 * 返回时已经写出第一条消息 `ready`，读取循环在后台推进，`closed` 在释放完成后
 * resolve。出错路径：一行非法 JSON 回 `-32700` 并继续读；未知方法回 `-32601`；
 * 参数不对回 `-32602`；并发 run 回 `-32001`；`shutdown` 之后的请求回 `-32002`。
 * @param options - 输入输出流、harness 选项与可选的工厂替换。
 * @returns 已启动的 server 句柄。
 */
export async function createRpcServer(options: RpcServerOptions): Promise<RpcServer> {
  const build = options.buildHarness ?? createHarness
  // 没有交互 UI：调用方没给审批函数时一律拒绝，`--yes` 由调用方注入 approve。
  const harness = await build({
    ...options.harnessOptions,
    approve: options.harnessOptions?.approve ?? (async () => false),
  })

  let outputClosed = false
  let activeRun: ActiveRun | undefined
  let releasePromise: Promise<void> | undefined
  let resolveClosed!: () => void
  let rejectClosed!: (error: unknown) => void
  const closed = new Promise<void>((resolve, reject) => {
    resolveClosed = resolve
    rejectClosed = reject
  })
  const disposers: Array<() => void> = []

  /**
   * 写一行协议；输出已关闭或底层已断开时静默丢弃。
   * @param message - 可 JSON 序列化的协议消息。
   */
  const write = (message: unknown): void => {
    if (outputClosed) return
    try {
      options.output.write(`${JSON.stringify(message)}\n`)
    } catch {
      // 客户端已经断开：不再尝试写，后续读取会以 EOF 收场。
      outputClosed = true
    }
  }

  /**
   * 发一条 `event` 通知。
   * @param event - 事件内容。
   */
  const emit = (event: RpcEvent): void => {
    write(eventNotification(event))
  }

  /**
   * 回一条成功响应；通知不回。
   * @param meta - 请求 id。
   * @param result - 方法结果。
   */
  const answer = (meta: RequestMeta, result: unknown): void => {
    if (meta.id === undefined) return
    write({ jsonrpc: '2.0', id: meta.id, result })
  }

  /**
   * 回一条错误响应；通知不回。
   * @param meta - 请求 id；非法消息可能为 `{ id: null }`。
   * @param code - 错误码。
   * @param message - 人类可读的原因。
   */
  const answerError = (meta: RequestMeta, code: number, message: string): void => {
    if (meta.id === undefined) return
    write({ jsonrpc: '2.0', id: meta.id, error: { code, message } })
  }

  disposers.push(harness.ctx.on('loop/delta', (_agent, text) => {
    emit({ type: 'delta', text })
  }))
  disposers.push(harness.ctx.on('record/append', (record, event) => {
    if (record.id !== harness.record.id) return
    if (event.type === 'assistant/message') {
      // 工具名来自 assistant 消息；参数不进入协议，调用方只关心“请求了什么”。
      const data = event.data as { toolCalls?: readonly { name?: unknown }[] }
      for (const call of data.toolCalls ?? []) {
        if (typeof call.name === 'string') emit({ type: 'tool', name: call.name })
      }
    } else if (event.type === 'tool/result') {
      const data = event.data as { content?: unknown; isError?: unknown }
      emit({
        type: 'tool-result',
        content: typeof data.content === 'string' ? data.content : '',
        isError: data.isError === true,
      })
    }
  }))
  disposers.push(harness.ctx.on('agent/error', (_agent, error) => {
    // 取消会以 abort 形式经过 agent/error；那不是失败，也不该发 error 事件。
    if (activeRun === undefined || activeRun.cancelRequested) return
    activeRun.errorNotified = true
    emit({ type: 'error', message: messageOf(error) })
  }))

  /**
   * 跑一次 run：发输入、等 idle、从本轮事件里取最终 assistant 文本。
   *
   * 成功回 `{ content, sessionId }` 并发 `done`；取消回 `{ cancelled: true }`，
   * 不发 `done`；失败先发 `error`（若 `agent/error` 没发过）再回 `-32000`。
   * @param run - 本次 run 的状态。
   * @param prompt - 用户输入。
   * @param meta - 请求 id。
   */
  const executeRun = async (run: ActiveRun, prompt: string, meta: RequestMeta): Promise<void> => {
    // 旁路写入可能还在队列里：切点与读取都要先等队列排空。
    await harness.record.settled()
    const startSeq = harness.record.seq
    try {
      harness.agent.send({ content: prompt })
      await harness.agent.whenIdle()
      await harness.record.settled()
      const events = harness.record.events()
      let content = ''
      for (let index = startSeq; index < events.length; index += 1) {
        const event = events[index]
        if (event === undefined || event.type !== 'assistant/message') continue
        const data = event.data as { content?: unknown }
        content = typeof data.content === 'string' ? data.content : ''
      }
      emit({ type: 'done' })
      answer(meta, { content, sessionId: harness.sessionId })
    } catch (error) {
      if (run.cancelRequested) {
        answer(meta, { cancelled: true })
        return
      }
      if (!run.errorNotified) emit({ type: 'error', message: messageOf(error) })
      answerError(meta, RPC_ERROR_CODES.runFailed, messageOf(error))
    } finally {
      if (activeRun === run) activeRun = undefined
    }
  }

  /**
   * 处理一行协议消息。
   * @param line - 不含换行的一条消息。
   * @returns 服务端是否该停止读取（`shutdown` 时 true）。
   */
  const handleLine = (line: string): boolean => {
    // Windows 工具（PowerShell 管道、cmd 重定向）可能带 UTF-8 BOM；它不是正文。
    const text = line.startsWith('\uFEFF') ? line.slice(1) : line
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      answerError({ id: null }, RPC_ERROR_CODES.parseError, 'invalid JSON')
      return false
    }
    const message = asRecord(parsed)
    if (message === undefined) {
      answerError({ id: null }, RPC_ERROR_CODES.invalidRequest, 'a message must be a JSON object')
      return false
    }
    const hasId = Object.prototype.hasOwnProperty.call(message, 'id')
    if (hasId && message.id !== null && typeof message.id !== 'string' && typeof message.id !== 'number') {
      answerError({ id: null }, RPC_ERROR_CODES.invalidRequest, 'id must be a string, a number or null')
      return false
    }
    const meta: RequestMeta = { id: hasId ? (message.id as RpcId) : undefined }
    if (message.jsonrpc !== '2.0') {
      answerError(meta, RPC_ERROR_CODES.invalidRequest, 'jsonrpc must be "2.0"')
      return false
    }
    if (typeof message.method !== 'string' || message.method === '') {
      answerError(meta, RPC_ERROR_CODES.invalidRequest, 'method must be a non-empty string')
      return false
    }
    const params = message.params === undefined ? {} : message.params
    switch (message.method) {
      case 'run': {
        const fields = asRecord(params)
        const prompt = fields?.prompt
        if (typeof prompt !== 'string' || prompt.trim() === '') {
          answerError(
            meta,
            RPC_ERROR_CODES.invalidParams,
            'run params must be an object with a non-empty "prompt" string',
          )
          return false
        }
        if (activeRun !== undefined) {
          answerError(meta, RPC_ERROR_CODES.runInProgress, 'a run is already in progress; wait for it to finish')
          return false
        }
        const run: ActiveRun = { cancelRequested: false, errorNotified: false }
        activeRun = run
        // run 在后台推进：读取循环必须能继续处理同一时刻到来的 cancel。
        void executeRun(run, prompt, meta)
        return false
      }
      case 'cancel': {
        const run = activeRun
        if (run === undefined) {
          answer(meta, { cancelled: false })
          return false
        }
        run.cancelRequested = true
        harness.agent.cancel({ kind: 'user' })
        answer(meta, { cancelled: true })
        return false
      }
      case 'shutdown': {
        answer(meta, { ok: true })
        return true
      }
      default:
        answerError(
          meta,
          RPC_ERROR_CODES.methodNotFound,
          `unknown method "${message.method}"; expected "run", "cancel" or "shutdown"`,
        )
        return false
    }
  }

  /**
   * 释放 harness 并关闭输出；只跑一次。
   * @returns 释放完成后 fulfilled；`harness.dispose()` 失败时 reject。
   */
  const release = (): Promise<void> => {
    releasePromise ??= (async () => {
      for (const dispose of disposers.splice(0)) dispose()
      // 先停写再拆 harness：拆解期间的 agent/error 不该再写协议；输出在 dispose 后关闭。
      outputClosed = true
      options.input.destroy?.()
      let failure: unknown
      try {
        await harness.dispose()
      } catch (error) {
        failure = error
      }
      options.output.end?.()
      if (failure === undefined) {
        resolveClosed()
        return
      }
      rejectClosed(failure)
      throw failure
    })()
    return releasePromise
  }

  /**
   * 按行读取输入并逐条处理；EOF 或 `shutdown` 后释放。
   * @returns 释放完成后 fulfilled。
   */
  const pump = async (): Promise<void> => {
    const decoder = new StringDecoder('utf8')
    let pending = ''
    try {
      for await (const chunk of options.input) {
        pending += typeof chunk === 'string' ? chunk : decoder.write(chunk)
        let boundary = pending.indexOf('\n')
        while (boundary >= 0) {
          const raw = pending.slice(0, boundary)
          pending = pending.slice(boundary + 1)
          const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
          if (line.trim() !== '' && handleLine(line)) return
          boundary = pending.indexOf('\n')
        }
      }
      // EOF：最后一行没有换行符时也算一条消息。
      pending += decoder.end()
      const tail = pending.trim()
      if (tail !== '') handleLine(tail)
    } catch {
      // 输入流被提前销毁（dispose、管道断开）：等同于 EOF。
    } finally {
      await release().catch(() => {})
    }
  }

  write({
    jsonrpc: '2.0',
    method: 'ready',
    params: Object.freeze({ sessionId: harness.sessionId, home: harness.home }),
  })
  void pump()

  return Object.freeze({
    sessionId: harness.sessionId,
    home: harness.home,
    closed,
    dispose: release,
  })
}

/** `runStdioRpc()` 的选项：输入输出可选，缺省用本进程的 stdin/stdout。 */
export interface RpcStdioOptions extends Omit<RpcServerOptions, 'input' | 'output'> {
  /** 请求输入；缺省 `process.stdin`。 */
  readonly input?: RpcInput
  /** 协议输出；缺省 `process.stdout`。 */
  readonly output?: RpcOutput
}

/**
 * 在进程的 stdin/stdout 上跑一个 server。
 *
 * `SIGINT` / `SIGTERM` 与 `shutdown`、EOF 走同一条释放路径：协议调用方可能已经
 * 断开，harness 仍然要释放。本函数只在释放完成后返回，调用方不需要自己管退出。
 * @param options - harness 选项与可选的输入输出替换。
 * @returns 释放并关闭输出后 fulfilled；释放失败时 reject。
 */
export async function runStdioRpc(options: RpcStdioOptions = {}): Promise<void> {
  const server = await createRpcServer({
    ...options,
    input: options.input ?? process.stdin,
    output: options.output ?? process.stdout,
  })
  const stop = (): void => {
    void server.dispose().catch(() => {})
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    await server.closed
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}
