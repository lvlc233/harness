/**
 * 判定层：一条用户消息该由哪种工作方式接。
 *
 * 判定的形状只有一种——给清单、强制调用一个工具、读回参数。判定只产出建议，
 * 不改会话状态；“换方式”由调用方在它自己的次序里做。失败一律抛 {@link JudgeError}，
 * 由调用方决定照常开工并写一行原因，判定者不做任何补救。
 *
 * @module @new-harness/judge
 */
import type { LlmRegistry, LlmUsage, ModelRoute, ToolSchema } from '@new-harness/llm'
import { systemMessage, userMessage } from '@new-harness/llm'

/** 一个可选的工作方式：id 加它自己写的“什么时候该用我”。 */
export interface JudgeModeCandidate {
  /** 方式 id；判定结果必须是其中之一。 */
  readonly id: string
  /** 该方式自己的说明，原样交给判定者，不加工、不排序。 */
  readonly description: string
}

/** 判定一次的输入。清单由调用方给，判定者不自己去取。 */
export interface JudgeInput {
  /** 用户这条消息的正文。 */
  readonly message: string
  /** 最近几条用户消息，给依赖上下文的说法一点背景；省略表示只看这条。 */
  readonly recent?: readonly string[]
  /** 全部可选方式，原样排列。 */
  readonly modes: readonly JudgeModeCandidate[]
}

/** 判定结果的编码方式：三种都能表达“选了谁、为什么”。 */
export type JudgeEncoding = 'tool' | 'json-schema' | 'json-object'

/** 判定成功的结论。 */
export interface JudgeVerdict {
  /** 选中的方式 id，保证在输入清单里。 */
  readonly mode: string
  /** 判定者给的一句人话理由。 */
  readonly reason: string
  /** 这次结论是按哪种编码拿到的。 */
  readonly encoding: JudgeEncoding
  /** 判定那次调用落到的 provider。 */
  readonly provider: string
  /** 判定那次调用使用的模型。 */
  readonly model: string
  /** 这次判定花的时间，毫秒。 */
  readonly ms: number
  /** provider 在终止事件里带回的 token 用量；没带时省略。 */
  readonly usage?: LlmUsage
}

/** 判定失败的四个原因；没有第五种，也没有“再试一次”。 */
export type JudgeFailureCode = 'unavailable' | 'timeout' | 'unknown-mode' | 'bad-shape'

/** 判定失败。消息是给人看的真原因，`code` 是给调用方分类的。 */
export class JudgeError extends Error {
  /** 失败分类。 */
  readonly code: JudgeFailureCode

  /**
   * @param code - 失败分类。
   * @param message - 一句人话原因，直接可以放到界面上。
   */
  constructor(code: JudgeFailureCode, message: string) {
    super(message)
    this.name = 'JudgeError'
    this.code = code
  }
}

/**
 * 一个判定者。
 *
 * `canJudge` 为 false 的判定者不许出现在可选项里：它没法按模板回话，选了也只会
 * 在下一条消息上失败一次。能力缺失要提前说，不在运行时兜底。
 */
export interface ModeJudge {
  /** 稳定标识，进记录。 */
  readonly id: string
  /** 面板上显示的人话名字。 */
  readonly label: string
  /** 能否按模板回话（会调工具）；false 的不列为可选。 */
  readonly canJudge: boolean
  /**
   * 判一次。
   * @param input - 消息与方式清单。
   * @param signal - 外部取消信号。
   * @returns 结论；失败抛 {@link JudgeError}。
   */
  decide(input: JudgeInput, signal?: AbortSignal): Promise<JudgeVerdict>
}

/** 内置判定者的选项。 */
export interface SessionModelJudgeOptions {
  /** LLM 注册表，用它发起那一次调用。 */
  readonly llm: Pick<LlmRegistry, 'call' | 'resolveModel'>
  /** 当前会话的模型；每次判定时现取，切换模型后立刻跟随。 */
  readonly route: () => ModelRoute
  /** 最多等多久；超时按 timeout 失败。默认 8 秒。 */
  readonly timeoutMs?: number
  /** 输出预算；只要两个字段，给够即可。默认 512。 */
  readonly maxTokens?: number
  /** 判定者 id；默认 `session-model`。 */
  readonly id?: string
  /** 面板上显示的名字；默认“会话当前模型”。 */
  readonly label?: string
}

/** 判定工具的固定名字。 */
const DECIDE_TOOL = 'decide_mode'

/**
 * 内置判定者：用会话当前模型，强制调用一个带模板的工具。
 *
 * 只有一种实现路径——不解析自由文本、不重试、不换格式。模型不会调工具时，
 * 结果是 `bad-shape` 而不是悄悄退化成猜。
 * @param options - LLM、模型来源、超时与预算。
 * @returns 判定者。
 */
export function sessionModelJudge(options: SessionModelJudgeOptions): ModeJudge {
  const timeoutMs = options.timeoutMs ?? 8000
  const maxTokens = options.maxTokens ?? 512
  return {
    id: options.id ?? 'session-model',
    label: options.label ?? '会话当前模型',
    canJudge: true,
    async decide(input, signal) {
      if (input.modes.length === 0) {
        throw new JudgeError('unknown-mode', '没有可判的工作方式')
      }
      const started = Date.now()
      const timeout = AbortSignal.timeout(timeoutMs)
      const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
      const route = options.route()
      const lowest = options.llm.resolveModel(route)?.reasoningEfforts?.[0]
      let reply
      try {
        reply = await options.llm.call(
          {
            route,
            messages: [
              systemMessage(promptOf(input.modes)),
              userMessage(requestOf(input)),
            ],
            tools: [decideTool(input.modes)],
            toolChoice: { name: DECIDE_TOOL },
            maxTokens,
            temperature: 0,
            ...(lowest === undefined ? {} : { reasoningEffort: lowest.id }),
          },
          { signal: combined },
        )
      } catch (error) {
        if (timeout.aborted && signal?.aborted !== true) {
          throw new JudgeError('timeout', `判定超过 ${timeoutMs} 毫秒没回来`)
        }
        throw new JudgeError('unavailable', oneLine(error))
      }
      const call = reply.toolCalls.find((item) => item.name === DECIDE_TOOL)
      if (call === undefined) {
        const spent = reply.usage === undefined ? '' : `，输出 ${reply.usage.outputTokens} tokens`
        throw new JudgeError(
          'bad-shape',
          `判定者没有按模板回答（结束原因 ${reply.finishReason}${spent}）`,
        )
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(call.arguments)
      } catch {
        throw new JudgeError('bad-shape', `判定参数不是 JSON（${call.arguments.slice(0, 120)}）`)
      }
      const shape = parsed as { mode?: unknown; reason?: unknown }
      if (typeof shape.mode !== 'string' || !input.modes.some((mode) => mode.id === shape.mode)) {
        throw new JudgeError('unknown-mode', `判定给了清单外的名字（${String(shape.mode)}）`)
      }
      const reason = typeof shape.reason === 'string' && shape.reason.trim() !== ''
        ? shape.reason.trim()
        : '判定者没有给理由'
      return {
        mode: shape.mode,
        reason,
        encoding: 'tool',
        provider: route.provider,
        model: route.model,
        ms: Date.now() - started,
        ...(reply.usage === undefined ? {} : { usage: reply.usage }),
      }
    },
  }
}

/**
 * 把一次失败的调用压成一行能放到界面上的原因。
 *
 * 只留第一行、最多 200 字：provider 常把整份响应体塞进 `message`，界面要的是
 * "为什么没判成"，不是一屏 JSON。原文仍然完整地留在宿主日志里，这里不复制第二份。
 * @param error - 失败原因。
 * @returns 单行文本。
 */
function oneLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  const line = text.split('\n')[0] ?? text
  return line.length <= 200 ? line : `${line.slice(0, 200)}…`
}

/**
 * 判定用的系统提示词。
 *
 * 只有三样：要做什么、清单（原样）、必须调用工具。没有任何“什么情况派给谁”
 * 的枚举，也没有示例答案——示例答案等于把那张表塞回来。
 * @param modes - 全部方式。
 * @returns 系统提示词。
 */
function promptOf(modes: readonly JudgeModeCandidate[]): string {
  const list = modes.map((mode) => `- ${mode.id}：${mode.description}`).join('\n')
  return [
    '你的任务是判断这一条消息该由哪种工作方式接，并说出理由。',
    '可选的工作方式（每种方式自己写的说明，原样列出）：',
    list,
    `必须调用 ${DECIDE_TOOL} 工具回答；mode 只能是上面清单里的 id。`,
    'reason 写成一句人话，说明为什么这么选，不要复述方式的名字。',
  ].join('\n')
}

/**
 * 判定用的用户消息：最近几句在前，新消息在最后。
 * @param input - 判定输入。
 * @returns 用户消息正文。
 */
function requestOf(input: JudgeInput): string {
  const recent = input.recent === undefined || input.recent.length === 0
    ? ''
    : `最近几条消息：\n${input.recent.map((line) => `- ${line}`).join('\n')}\n\n`
  return `${recent}新消息：${input.message}`
}

/**
 * 判定工具的声明：两个字段，`mode` 用清单 id 收窄取值。
 * @param modes - 全部方式。
 * @returns 工具声明。
 */
function decideTool(modes: readonly JudgeModeCandidate[]): ToolSchema {
  return {
    name: DECIDE_TOOL,
    description: '给出这条消息该用的工作方式，以及一句人话理由。',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: modes.map((mode) => mode.id),
          description: '清单里的方式 id',
        },
        reason: {
          type: 'string',
          description: '为什么选它，一句人话',
        },
      },
      required: ['mode', 'reason'],
      additionalProperties: false,
    },
  }
}
