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
 * 失败语义分三层：
 * - 没拿到任何 HTTP 响应的网络失败按有限次数重试（3 次，200/400ms 退避）；
 *   超时与取消不重试——请求可能已经送达，重发会重复副作用。
 * - 请求已经到达 supervisor 却回了 409（冲突）：不重试、不当成“失败”，先读
 *   `/status` 与 `/candidate`，把 `candidate-exists` / `applied` / `not-applied`
 *   / `unknown` 连同真实状态交回模型。典型场景是“服务端已处理但响应丢了”。
 * - 重试用尽仍连不上时，把尝试次数与最后一次原因原文交回，不吞成空结果。
 *
 * supervisor 重启不丢候选：启动时它会恢复 `state.candidate`——shell 候选重新起
 * 只读预览，world 候选重新 boot 候选 hostd 并起读写预览；恢复成功就继续保留，
 * 失败才清理并记一条 `candidate-recovery-failed`。所以重启后 `/candidate` 通常
 * 还在；工具只报告它读到的状态，不重发写请求，也不假装候选还在。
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

/**
 * 调 supervisor 控制面的超时。
 *
 * 必须覆盖 supervisor 的最坏耗时，否则一次真实的慢构建会被工具提前掐断：
 * 子 agent 20 分钟 + 构建 3 分钟 + 候选冻结 5 秒 + 候选 boot 30 秒 + 预览健康
 * 检查。30 分钟覆盖这条链路并留出余量。缩短它等于把 supervisor 的合法长任务
 * 当成失败，不能用重试或更短的超时来“遮盖”慢构建。
 */
export const CONTROL_TIMEOUT_MS = 30 * 60_000

/** 读 `/status` 与 `/candidate` 的超时：控制面在本机，状态读取不该拖太久。 */
const STATE_READ_TIMEOUT_MS = 15_000

/** 控制面网络失败时的最多尝试次数（含首次）；只覆盖短暂连接抖动。 */
const CONTROL_ATTEMPTS = 3

/** 首次退避毫秒；之后按 2 的幂增长。 */
const CONTROL_RETRY_BASE_MS = 200

/** 冲突结果里被判为“已知未生效”的候选；用于 keep/cancel 的读回。 */
interface ControlCandidate {
  /** 候选 id。 */
  readonly id?: string
  /** 候选种类：world（整世界）或 shell（只换壳）。 */
  readonly kind?: string
  /** 候选 hostd 地址（world）。 */
  readonly url?: string
  /** 候选壳预览地址。 */
  readonly previewUrl?: string
  /** 候选 home 目录。 */
  readonly home?: string
  /** 候选 release。 */
  readonly release?: { readonly releaseId?: string }
}

/** 一个 world 指针（current/previous）。 */
interface ControlWorld {
  /** world 名字；老 state 可能没有。 */
  readonly name?: string
  /** release id。 */
  readonly releaseId?: string
  /** world 的 home 目录。 */
  readonly home?: string
}

/** supervisor 控制面此刻的真实状态。 */
interface ControlSnapshot {
  /** 正在准备的候选；没有时省略。 */
  readonly candidate?: ControlCandidate
  /** 当前 world。 */
  readonly current?: ControlWorld
  /** 上一个 world。 */
  readonly previous?: ControlWorld | null
}

/** 一次控制面调用的结果：成功体或冲突。 */
type ControlReply =
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly conflict: ControlRefusal }

/**
 * 控制面连不上（没有拿到任何 HTTP 响应）。
 *
 * `retryable` 由失败原因决定：连接被拒、连接被重置这类「端点暂时不在」值得重试；
 * 超时不重试——30 分钟后超时说明请求早已发出，重发可能再建一个候选。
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
 * 控制面给了 HTTP 应答但状态是冲突（4xx/5xx，重点是 409）。
 *
 * 它不是“请求一定没生效”：服务端可能已经处理过，只是响应没回来。调用方据此去
 * 读真实状态，而不是直接报失败、更不能重发写请求。
 */
class ControlRefusal extends Error {
  /** HTTP 状态码。 */
  readonly status: number
  /** supervisor 的稳定错误码；没有错误体时是 `http-<status>`。 */
  readonly code: string

  /**
   * @param status - HTTP 状态码。
   * @param code - supervisor 错误码。
   * @param message - 给模型看的原因。
   */
  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'ControlRefusal'
    this.status = status
    this.code = code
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
     * 最近一次成功创建的候选；只用来在读回冲突时判断“是不是已经生效”。
     * 不落盘、不跨进程、不假装是 supervisor 的状态。
     */
    let knownCandidate: { readonly id: string; readonly releaseId?: string } | undefined

    /**
     * 发一次控制面请求，不重试。
     *
     * 网络失败抛 {@link ControlUnreachableError}，HTTP 拒绝抛
     * {@link ControlRefusal}；两者都不在这里吞掉。
     * @param method - HTTP 方法。
     * @param path - 路径。
     * @param body - POST 的 JSON 体。
     * @param timeoutMs - 本次请求的超时。
     * @returns 成功响应的解析结果。
     */
    const request = async (
      method: 'GET' | 'POST',
      path: string,
      body: unknown,
      timeoutMs: number,
    ): Promise<unknown> => {
      let response: Response
      try {
        response = await fetch(`${url}${path}`, {
          method,
          ...(method === 'POST'
            ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
            : {}),
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch (error) {
        throw new ControlUnreachableError(describe(error), isRetryableFailure(error))
      }
      const text = await response.text()
      if (!response.ok) {
        let failure: { code?: unknown; message?: unknown } | undefined
        if (text !== '') {
          try {
            failure = (JSON.parse(text) as { error?: { code?: unknown; message?: unknown } }).error
          } catch {
            // 错误体不是 JSON 时按原文回传，不当成调用失败。
            failure = undefined
          }
        }
        const code = typeof failure?.code === 'string' ? failure.code : `http-${response.status}`
        const message = typeof failure?.message === 'string' ? failure.message : text.slice(0, 500)
        throw new ControlRefusal(response.status, code, message)
      }
      return text === '' ? undefined : JSON.parse(text) as unknown
    }

    /**
     * 调一次 supervisor 控制面；网络错误按有限次数重试。
     *
     * 只有「没拿到响应」的网络失败重试。supervisor 已经给出 HTTP 应答就是最终
     * 结果：成功原样返回，409 冲突交回调用方去读状态，其它拒绝原样抛出。
     * 重试次数用尽后仍把最后一次原因原文交出，不吞成空结果。
     * @param path - 路径。
     * @param body - JSON 体。
     * @returns 成功体或冲突。
     */
    const call = async (path: string, body: unknown): Promise<ControlReply> => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return { ok: true, body: await request('POST', path, body, CONTROL_TIMEOUT_MS) }
        } catch (error) {
          // 409 是“可能已经发生但响应丢了”的冲突：不重试，交给调用方读状态。
          // 其它 HTTP 拒绝（400/5xx）语义明确，原样上抛，不去猜状态。
          if (error instanceof ControlRefusal && error.status === 409) {
            return { ok: false, conflict: error }
          }
          if (
            !(error instanceof ControlUnreachableError)
            || !error.retryable
            || attempt >= CONTROL_ATTEMPTS
          ) {
            if (error instanceof ControlUnreachableError) {
              throw new Error(`cannot reach supervisor at ${url} after ${attempt} attempt(s): ${error.message}`)
            }
            if (error instanceof ControlRefusal) {
              throw new Error(`supervisor refused (${error.code}): ${error.message}`)
            }
            throw error
          }
          await sleep(CONTROL_RETRY_BASE_MS * 2 ** (attempt - 1))
        }
      }
    }

    /**
     * 读 supervisor 的真实状态；读不到时明确返回失败。
     * @returns 状态快照，或读取失败原因。
     */
    const readState = async (): Promise<
      { readonly ok: true; readonly state: ControlSnapshot } | { readonly ok: false; readonly error: string }
    > => {
      try {
        const status = await request('GET', '/status', undefined, STATE_READ_TIMEOUT_MS) as {
          state?: { current?: ControlWorld | null; previous?: ControlWorld | null; candidate?: ControlCandidate }
        } | undefined
        // `/candidate` 是候选的权威来源；`/status` 里的同名字段只在它缺失时补位。
        const candidateReply = await request('GET', '/candidate', undefined, STATE_READ_TIMEOUT_MS) as {
          candidate?: ControlCandidate | null
        } | undefined
        const fromStatus = status?.state?.candidate
        const fromCandidate = candidateReply?.candidate ?? undefined
        return {
          ok: true,
          state: {
            ...(fromCandidate === undefined && fromStatus === undefined
              ? {}
              : { candidate: fromCandidate ?? fromStatus }),
            ...(status?.state?.current === undefined || status.state.current === null
              ? {}
              : { current: status.state.current }),
            ...(status?.state?.previous === undefined
              ? {}
              : { previous: status.state.previous }),
          },
        }
      } catch (error) {
        return { ok: false, error: describe(error) }
      }
    }

    /**
     * 拼一张候选快照给模型看；字段只取 supervisor 真给的值。
     * @param candidate - 控制面里的候选。
     * @returns JSON 形状的候选描述。
     */
    const candidatePayload = (candidate: ControlCandidate | undefined): Record<string, unknown> | null => {
      if (candidate === undefined) return null
      return {
        ...(candidate.id === undefined ? {} : { candidateId: candidate.id }),
        ...(candidate.kind === undefined ? {} : { kind: candidate.kind }),
        ...(candidate.previewUrl === undefined ? {} : { previewUrl: candidate.previewUrl }),
        ...(candidate.url === undefined ? {} : { hostdUrl: candidate.url }),
        ...(candidate.release?.releaseId === undefined ? {} : { releaseId: candidate.release.releaseId }),
      }
    }

    /**
     * 把一次冲突读回成工具结果。
     *
     * `resolve` 决定 outcome：`self_modify` 只关心“候选是否已经存在”；`keep`
     * 在有已知候选时能用 `current.releaseId` 证明是否已生效。
     * @param conflict - supervisor 的拒绝。
     * @param resolve - 按真实状态给出 outcome。
     * @returns 工具结果；`unknown` 是失败，其余是“已发生”的事实。
     */
    const conflictResult = async (
      conflict: ControlRefusal,
      resolve: (state: ControlSnapshot | undefined) => {
        readonly outcome: 'candidate-exists' | 'applied' | 'not-applied' | 'unknown'
        readonly note: string
      },
    ): Promise<ToolResult> => {
      const read = await readState()
      const state = read.ok ? read.state : undefined
      const resolved = resolve(state)
      const payload = {
        outcome: resolved.outcome,
        conflict: { status: conflict.status, code: conflict.code, message: conflict.message },
        note: resolved.note,
        ...(read.ok ? {} : { stateError: read.error }),
        candidate: candidatePayload(state?.candidate),
        ...(state?.current === undefined ? {} : { current: state.current }),
        next: resolved.outcome === 'candidate-exists'
          ? 'A candidate already exists on the supervisor (the earlier request was processed). Inspect it, then call self_modify_keep or self_modify_cancel; do not call self_modify again.'
          : resolved.outcome === 'applied'
            ? 'The earlier request was applied. No further action is needed.'
            : 'The supervisor state was read back; decide from it instead of re-sending the same request.',
      }
      return {
        content: JSON.stringify(payload, null, 2),
        // candidate-exists 与 applied 都是“事情已经发生”的答案，不是错误；
        // unknown 才是真的不知道结果。
        isError: resolved.outcome === 'unknown',
      }
    }

    ctx.tools.declare({
      name: 'self_modify',
      description: 'Ask a child agent to modify this project inside an isolated candidate worktree. The supervisor commits the worktree, builds a candidate artifact from that commit, and returns its preview URL. The live workspace and live branch are untouched until self_modify_keep. Changes that produce no runnable artifact (docs/tests/scripts only) are landed into the live branch immediately and return kind "source".',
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
          const reply = await call('/self-modify', {
            instruction: parsed.instruction,
            ...(parsed.label === undefined ? {} : { label: parsed.label }),
            ...(provider === undefined ? {} : { provider }),
            ...(model === undefined ? {} : { model }),
          })
          if (!reply.ok) {
            return await conflictResult(reply.conflict, (state) => (state?.candidate === undefined
              ? {
                outcome: 'unknown',
                note: `supervisor refused with ${reply.conflict.code} but reports no candidate; the request may not have started, and it was not retried.`,
              }
              : {
                outcome: 'candidate-exists',
                note: 'a candidate already exists; the earlier request was processed and its response was lost.',
              }))
          }
          const result = reply.body as {
            worktree?: { id?: string; path?: string }
            kind?: string
            build?: { artifactDir?: string; releaseId?: string; durationMs?: number }
            candidate?: ControlCandidate
          }
          const candidate = result.candidate
          if (candidate?.id !== undefined) {
            knownCandidate = {
              id: candidate.id,
              ...(candidate.release?.releaseId === undefined ? {} : { releaseId: candidate.release.releaseId }),
            }
          }
          if (result.kind === 'source') {
            return {
              content: JSON.stringify({
                outcome: 'source-landed',
                worktree: result.worktree?.id,
                commit: (result as { commit?: string }).commit,
                note: 'The change only touched files that produce no runnable artifact (docs, tests, scripts), so it was committed straight into the live branch. Nothing to keep or cancel.',
              }, null, 2),
            }
          }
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
      description: 'Keep the candidate created by self_modify: the supervisor runs the keep gate, lands the candidate commit into the live branch, then switches current to the candidate artifact. A gate failure leaves both the pointer and the source untouched.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async (): Promise<ToolResult> => {
        try {
          const reply = await call('/candidate/keep', {})
          if (!reply.ok) {
            return await conflictResult(reply.conflict, (state) => {
              // keep 生效的证据：候选没了，且 current 就是那个候选的 release。
              if (
                knownCandidate !== undefined
                && state?.candidate === undefined
                && state?.current?.releaseId !== undefined
                && state.current.releaseId === knownCandidate.releaseId
              ) {
                return { outcome: 'applied', note: 'current is already the candidate release; the earlier keep was applied.' }
              }
              if (state?.candidate !== undefined) {
                return { outcome: 'not-applied', note: 'the candidate is still on the supervisor; keep did not run.' }
              }
              return {
                outcome: 'unknown',
                note: 'no candidate remains and current does not match the candidate this tool created; cannot prove whether keep ran.',
              }
            })
          }
          const result = reply.body as { current?: ControlWorld }
          knownCandidate = undefined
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
          const reply = await call('/candidate/cancel', {})
          if (!reply.ok) {
            return await conflictResult(reply.conflict, (state) => {
              if (state?.candidate !== undefined) {
                return { outcome: 'not-applied', note: 'the candidate is still on the supervisor; cancel did not run.' }
              }
              if (knownCandidate !== undefined) {
                return { outcome: 'applied', note: 'no candidate remains on the supervisor; the earlier cancel was applied.' }
              }
              return { outcome: 'unknown', note: 'no candidate remains, but this tool has no candidate id to compare against.' }
            })
          }
          knownCandidate = undefined
          return { content: JSON.stringify({ outcome: 'cancelled' }, null, 2) }
        } catch (error) {
          return { content: `self_modify_cancel failed: ${describe(error)}`, isError: true }
        }
      },
    })
  }
}
