/**
 * 面向模型的 `self_modify` 工具：让 agent 在自己的候选 worktree 里改代码。
 *
 * 工具本身不写 live、不启动进程：它把 instruction 交给 supervisor 的
 * `/self-modify`，由 supervisor 建候选 worktree、起子 agent（候选 cwd +
 * windows-low 沙箱）、构建 artifact、创建候选。父 agent 拿回 candidate id 与
 * preview 地址后，再用 `self_modify_keep` / `self_modify_cancel` 决定去留。
 *
 * supervisor 地址来自宿主注入的 `HARNESS_SUPERVISOR_URL`；没有这个环境说明
 * 当前 hostd 不由 supervisor 托管，工具不挂载（不会伪造 supervisor）。
 *
 * 控制面的网络失败按有限次数重试：supervisor 短暂重启时，`self_modify` /
 * `keep` / `cancel` 不会因为一次连接被拒就让整轮失败。已经拿到 HTTP 应答的
 * 拒绝（包括 4xx/5xx）是最终结果，不重试；重试用尽后原因原文交回模型。
 *
 * @module @new-harness/tool-self-modify
 */

import { Service } from 'cordis'
import type { Context } from 'cordis'
import type { ToolResult } from '@new-harness/tools'

/** 父 agent 当前的模型选择；只用来给子 agent 当默认值。 */
export interface SelfModifySelection {
  /** provider id；省略时子 agent 按 profile 默认。 */
  readonly provider?: string
  /** model id；省略时子 agent 按 profile 默认。 */
  readonly model?: string
}

/** self_modify 的输入。 */
interface SelfModifyInput {
  /** 给子 agent 的任务描述。 */
  readonly instruction: string
  /** 可选的短标签。 */
  readonly label?: string
  /** 显式覆盖父 agent 的 provider。 */
  readonly provider?: string
  /** 显式覆盖父 agent 的 model。 */
  readonly model?: string
}

/** {@link SelfModifyTool} 的选项。 */
export interface SelfModifyToolOptions {
  /** 父 agent 的当前 selection；默认继承给子 agent。 */
  readonly selection?: SelfModifySelection
}

/** 调 supervisor 控制面的超时：子 agent + 构建可能很久。 */
const CONTROL_TIMEOUT_MS = 20 * 60_000

/** 控制面网络失败时的最多尝试次数（含首次）；supervisor 短暂重启不该让本轮直接失败。 */
const CONTROL_ATTEMPTS = 3

/** 首次退避毫秒；之后按 2 的幂增长。 */
const CONTROL_RETRY_BASE_MS = 200

/**
 * 控制面连不上（没有拿到任何 HTTP 响应）。
 *
 * `retryable` 由失败原因决定：连接被拒、连接被重置这类「端点暂时不在」值得重试；
 * 超时不重试——20 分钟后超时说明请求早已发出，重发可能再建一个候选。
 */
class ControlUnreachableError extends Error {
  /** 这次失败是否值得重试。 */
  readonly retryable: boolean

  /**
   * @param message - 完整原因文本。
   * @param retryable - 是否值得重试。
   */
  constructor(message: string, retryable: boolean) {
    super(message)
    this.name = 'ControlUnreachableError'
    this.retryable = retryable
  }
}

/**
 * 把错误压成一行。
 * @param error - 捕获到的错误。
 * @returns 描述文本。
 */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 判断一次 fetch 失败是否代表「端点暂时不在」。
 *
 * 超时与外部取消不重试：请求可能已经送达，重发会重复副作用。
 * @param error - fetch 抛出的错误。
 * @returns 值得重试时为 true。
 */
function isRetryableFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return true
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return false
  return true
}

/**
 * 等一段时间。
 * @param ms - 毫秒。
 * @returns 到点后 resolve。
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}


/**
 * 读 supervisor 控制面地址。
 * @returns 地址；没有配置时为 undefined。
 */
function supervisorUrl(): string | undefined {
  const value = process.env.HARNESS_SUPERVISOR_URL
  return value === undefined || value === '' ? undefined : value
}

/**
 * 解析 self_modify 的模型输入。
 * @param input - 模型给的值。
 * @returns 规范化输入；非法时为 undefined。
 */
function parseInput(input: unknown): SelfModifyInput | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const value = input as Record<string, unknown>
  if (typeof value.instruction !== 'string' || value.instruction.trim() === '') return undefined
  if (value.label !== undefined && typeof value.label !== 'string') return undefined
  if (value.provider !== undefined && (typeof value.provider !== 'string' || value.provider === '')) return undefined
  if (value.model !== undefined && (typeof value.model !== 'string' || value.model === '')) return undefined
  return {
    instruction: value.instruction.trim(),
    ...(value.label === undefined ? {} : { label: value.label }),
    ...(value.provider === undefined ? {} : { provider: value.provider }),
    ...(value.model === undefined ? {} : { model: value.model }),
  }
}

/** 挂载为 `ctx.selfModify` 的自我修改工具。 */
export class SelfModifyTool extends Service {
  /** 依赖工具注册表。 */
  static inject = ['tools']

  /**
   * @param ctx - 拥有工具注册表的 context。
   * @param options - 父 agent 的默认 selection。
   */
  constructor(ctx: Context, options: SelfModifyToolOptions = {}) {
    super(ctx, 'selfModify')
    const defaults: SelfModifySelection = options.selection ?? {}
    const url = supervisorUrl()
    if (url === undefined) return

    /**
     * 调一次 supervisor 控制面；网络错误按有限次数重试。
     *
     * 只有「没拿到响应」的网络失败重试：supervisor 短暂重启时工具不该让本轮直接
     * 失败。supervisor 已经给出 HTTP 应答（包括 4xx/5xx 拒绝）就是最终结果，不重试。
     * 重试次数用尽后仍把最后一次原因原文交出，不吞成空结果。
     * @param path - 路径。
     * @param body - JSON 体。
     * @returns 成功响应体。
     */
    const call = async (path: string, body: unknown): Promise<unknown> => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await callOnce(path, body)
        } catch (error) {
          if (
            !(error instanceof ControlUnreachableError)
            || !error.retryable
            || attempt >= CONTROL_ATTEMPTS
          ) {
            if (error instanceof ControlUnreachableError) {
              throw new Error(`cannot reach supervisor at ${url} after ${attempt} attempt(s): ${error.message}`)
            }
            throw error
          }
          await sleep(CONTROL_RETRY_BASE_MS * 2 ** (attempt - 1))
        }
      }
    }

    /**
     * 发一次控制面请求，不发重试。
     * @param path - 路径。
     * @param body - JSON 体。
     * @returns 成功响应体。
     */
    const callOnce = async (path: string, body: unknown): Promise<unknown> => {
      let response: Response
      try {
        response = await fetch(`${url}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
        })
      } catch (error) {
        throw new ControlUnreachableError(describe(error), isRetryableFailure(error))
      }
      const text = await response.text()
      const parsed = text === '' ? undefined : JSON.parse(text) as unknown
      if (!response.ok) {
        const failure = typeof parsed === 'object' && parsed !== null
          ? (parsed as { error?: { code?: unknown; message?: unknown } }).error
          : undefined
        const code = typeof failure?.code === 'string' ? failure.code : `http-${response.status}`
        const message = typeof failure?.message === 'string' ? failure.message : text.slice(0, 500)
        throw new Error(`supervisor refused (${code}): ${message}`)
      }
      return parsed
    }

    ctx.tools.declare({
      name: 'self_modify',
      description: 'Ask a child agent to modify this project inside an isolated candidate worktree, then build a candidate and return its preview URL. Does not change the live workspace; call self_modify_keep or self_modify_cancel afterwards.',
      parameters: {
        type: 'object',
        properties: {
          instruction: { type: 'string', description: 'What the child agent should change in the candidate worktree.' },
          label: { type: 'string', description: 'Optional short label for this candidate.' },
          provider: { type: 'string', description: 'Optional provider override for the child agent; defaults to the parent selection.' },
          model: { type: 'string', description: 'Optional model override for the child agent; defaults to the parent selection.' },
        },
        required: ['instruction'],
        additionalProperties: false,
      },
      execute: async (input): Promise<ToolResult> => {
        const parsed = parseInput(input)
        if (parsed === undefined) {
          return { content: 'self_modify requires a non-empty string instruction', isError: true }
        }
        try {
          const provider = parsed.provider ?? defaults.provider
          const model = parsed.model ?? defaults.model
          const result = await call('/self-modify', {
            instruction: parsed.instruction,
            ...(parsed.label === undefined ? {} : { label: parsed.label }),
            ...(provider === undefined ? {} : { provider }),
            ...(model === undefined ? {} : { model }),
          }) as {
            worktree?: { id?: string; path?: string }
            kind?: string
            build?: { artifactDir?: string; releaseId?: string; durationMs?: number }
            candidate?: { id?: string; kind?: string; previewUrl?: string; url?: string; home?: string }
          }
          const candidate = result.candidate
          return {
            content: JSON.stringify({
              outcome: 'candidate-ready',
              worktree: result.worktree?.id,
              kind: result.kind,
              candidateId: candidate?.id,
              previewUrl: candidate?.previewUrl,
              hostdUrl: result.kind === 'world' ? candidate?.url : undefined,
              releaseId: result.build?.releaseId,
              buildMs: result.build?.durationMs,
              selection: { provider, model },
              next: 'Inspect previewUrl/hostdUrl, then call self_modify_keep to switch the whole world/shell or self_modify_cancel to discard the candidate.',
            }, null, 2),
          }
        } catch (error) {
          return { content: `self_modify failed: ${describe(error)}`, isError: true }
        }
      },
    })

    ctx.tools.declare({
      name: 'self_modify_keep',
      description: 'Keep the candidate created by self_modify: switch current to the candidate world/shell. Requires that the candidate is healthy.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async (): Promise<ToolResult> => {
        try {
          const result = await call('/candidate/keep', {}) as { current?: { name?: string; releaseId?: string; home?: string } }
          return {
            content: JSON.stringify({ outcome: 'kept', current: result.current }, null, 2),
          }
        } catch (error) {
          return { content: `self_modify_keep failed: ${describe(error)}`, isError: true }
        }
      },
    })

    ctx.tools.declare({
      name: 'self_modify_cancel',
      description: 'Cancel the candidate created by self_modify: stop the candidate, delete its home, and leave current untouched.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async (): Promise<ToolResult> => {
        try {
          await call('/candidate/cancel', {})
          return { content: JSON.stringify({ outcome: 'cancelled' }, null, 2) }
        } catch (error) {
          return { content: `self_modify_cancel failed: ${describe(error)}`, isError: true }
        }
      },
    })
  }
}
