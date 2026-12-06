/**
 * 评测执行：把一个夹具目录（`<case>/session.jsonl` + 可选 `case.json`）当作一个
 * 可复现用例。先用 `@new-harness/session-replay` 的 `buildReplay()` 校验录制结构，
 * 再在只装 `@new-harness/bundle-core` 的最小 harness 上按录制逐轮喂输入：脚本化
 * provider 按调用序号回放录制的 `assistant/message`（token 用量取自录制的
 * `assistant/attempt`），夹具里出现的工具用录制好的 `tool/result` 应答，executor
 * 只返回录制内容，不碰文件、不跑命令、不访问网络。
 *
 * 断言按轮次给出「哪一轮 / 哪个断言 / 期望 vs 实际」：`expect.turns` 比执行出的
 * 轮数，`expect.tools` 比按顺序请求过的工具名，`expect.replies` 比每轮最终
 * assistant 文本。`fault` 在第 N 次模型调用注入 `throw` 或 `abort`，并强制要求它表现为
 * `agent/error` 且该轮以失败/取消收尾——注入没生效就是失败，不会被当成静默通过。
 *
 * 没有 `expect` 也没有 `fault` 的 case（包括没有 `case.json`）只做结构校验，不启动
 * harness，因此完全无副作用。
 *
 * @module @new-harness/eval
 */

import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createHarness } from '@new-harness/base'
import type { LlmProvider, ProviderFactory, StreamEvent, ToolCall } from '@new-harness/llm'
import { LlmProviderError } from '@new-harness/llm'
import type { ResolvedProfile } from '@new-harness/profile'
import type { RecordEvent } from '@new-harness/record'
import type { ToolDefinition } from '@new-harness/tools'
import { buildReplay } from '@new-harness/session-replay'

/**
 * 用例对执行结果的断言；每个字段缺省表示不断言。
 *
 * 字段值都在 `case.json` 的 `expect` 下给出，含义是「应该发生的录制事实」。
 */
export interface CaseExpectation {
  /** 执行出的轮数。 */
  readonly turns?: number
  /**
   * 按顺序请求过的工具名。
   *
   * 比较是逐位的：顺序不同、多了或少了都算失败；空数组表示「一轮工具都没请求」。
   */
  readonly tools?: readonly string[]
  /**
   * 每轮最终 assistant 文本，按轮次对齐。
   *
   * 「最终」指该轮最后一条 `assistant/message` 的 `content`；精确比较，不裁剪空白。
   * 比期望多出或少掉轮次同样失败。
   */
  readonly replies?: readonly string[]
}

/**
 * 一次模型调用的故障注入。
 *
 * `call` 是 1-based 的模型调用序号（与录制里 `assistant/message` 的出现顺序对齐）；
 * `throw` 让 provider 抛错，`abort` 让流以 `aborted` 终止事件结束。
 */
export interface CaseFault {
  /** 第几次模型调用注入故障；1-based。 */
  readonly call: number
  /** 注入方式：抛错，或让流以取消终止。 */
  readonly kind: 'throw' | 'abort'
}

/** 一个已加载的夹具：目录、录制事件与可选的模式/断言/故障。 */
export interface EvalCase {
  /** 用例名；`case.json.name` 优先，缺省用目录名。 */
  readonly name: string
  /** 用例目录（绝对路径或调用方给的相对路径原样）。 */
  readonly dir: string
  /** 录制文件路径。 */
  readonly sessionFile: string
  /** 录制里的 record 事件，按日志顺序。 */
  readonly events: readonly RecordEvent[]
  /**
   * 用例要跑的 Agent 模式 id；没有 `case.json.mode` 时省略。
   *
   * 省略时交给装配层的缺省（`react`）；模式文件按临时 home 解析，夹具需要
   * 自定义模式时把 `<home>/modes/<id>.md` 一起准备好。
   */
  readonly mode?: string
  /** `case.json` 的 `expect`；没有时省略。 */
  readonly expect?: CaseExpectation
  /** `case.json` 的 `fault`；没有时省略。 */
  readonly fault?: CaseFault
}

/** 一次用例实际跑出来的事实；失败诊断靠它区分「断言失败」和「没跑到」。 */
export interface CaseProduced {
  /** 执行出的轮数（新写下的 `turn/start` 条数）。 */
  readonly turns: number
  /** 每轮最终 assistant 文本；该轮没有 assistant 消息时是 undefined。 */
  readonly replies: readonly (string | undefined)[]
  /** 新录制的 `assistant/message.toolCalls` 里的工具名，按请求顺序。 */
  readonly tools: readonly string[]
  /** 每轮 `turn/end` 的 outcome；未收尾的轮是 undefined。 */
  readonly outcomes: readonly (string | undefined)[]
  /** `agent/error` 的错误消息，按发生顺序。 */
  readonly errors: readonly string[]
  /** 回放工具结果（executor 被调用）的次数。 */
  readonly toolResults: number
  /** 实际发起的模型调用次数。 */
  readonly providerCalls: number
}

/** 一个用例的执行结果。 */
export interface CaseResult {
  /** 用例名。 */
  readonly name: string
  /** 用例目录。 */
  readonly dir: string
  /** 全部失败项是否为空。 */
  readonly ok: boolean
  /** 失败原因；每项都带断言名与期望/实际。 */
  readonly failures: readonly string[]
  /** 实际跑出来的事实；只做结构校验时也会给出（来自录制投影）。 */
  readonly produced?: CaseProduced
}

/** 执行一个用例时的可选工作目录。 */
export interface RunCaseOptions {
  /**
   * harness home；给出时不创建临时目录、也不在结束后删除。
   *
   * 测试用它固定目录并断言副作用；省略时用 `<tmp>/harness-eval-home-*`，结束后删除。
   */
  readonly home?: string
  /**
   * 工具工作目录；给出时同样不创建、不删除。
   *
   * 省略时用 `<tmp>/harness-eval-cwd-*`，结束后删除。
   */
  readonly cwd?: string
}

/** 一个夹具目录里所有用例的结果。 */
export interface EvalReport {
  /** 被扫描的夹具目录。 */
  readonly dir: string
  /** 是否全部用例通过。 */
  readonly ok: boolean
  /** 按目录名排序的用例结果。 */
  readonly cases: readonly CaseResult[]
}

/** 只装 core 行的最小 profile：不挂文件、shell、web 等任何真实工具行。 */
const EVAL_PROFILE: ResolvedProfile = Object.freeze({
  name: 'eval',
  entry: 'chat',
  bundles: Object.freeze(['@new-harness/bundle-core']),
  compose: Object.freeze([]),
  rows: Object.freeze([]),
  warnings: Object.freeze([]),
})

/** 录制里的一条工具调用。 */
interface RecordedCall {
  /** 调用 id，用来和 `tool/result` 配对。 */
  readonly callId: string
  /** 工具名。 */
  readonly name: string
  /** 模型给出的原始 JSON 参数文本。 */
  readonly arguments: string
}

/** 录制里的一条工具结果。 */
interface RecordedResult {
  /** 返回给模型的文本。 */
  readonly content: string
  /** 是否失败结果。 */
  readonly isError: boolean
}

/** 录制里的一条 assistant 回复，按模型调用顺序存放。 */
interface RecordedReply {
  /** 回复正文。 */
  readonly content: string
  /** 本次调用请求的工具。 */
  readonly toolCalls: readonly ToolCall[]
  /** 录制里这次真实调用的 token 用量；取自 `assistant/attempt`，没录到时省略。 */
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number }
}

/** 从录制事件里抽出的执行计划：喂什么、回什么、工具结果是什么。 */
interface RecordingPlan {
  /** 每轮的用户输入，按 `turn/start` 顺序。 */
  readonly inputs: readonly string[]
  /** 每次模型调用要回放的 assistant 消息，按出现顺序。 */
  readonly replies: readonly RecordedReply[]
  /** 全部工具调用，按录制顺序；executor 按名字与参数匹配它们。 */
  readonly calls: readonly RecordedCall[]
  /** callId → 录制的工具结果。 */
  readonly results: ReadonlyMap<string, RecordedResult>
  /** 夹具里出现过的工具名，按首次请求顺序去重。 */
  readonly toolNames: readonly string[]
}

/** 一次执行里的计数器；provider 与 tool executor 共写。 */
interface Counters {
  /** 已发起的模型调用次数。 */
  calls: number
  /** executor 被调用（回放工具结果）的次数。 */
  toolResults: number
}

/**
 * 把任意错误压成单行文本。
 * @param error - 捕获到的值。
 * @returns 可直接写进 failures 的文本。
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 读取一个夹具目录：`session.jsonl` 必需，`case.json` 可选。
 *
 * 录制文件既可以是持久化写出的会话文件（首行是
 * `{"format":"new-harness.session",...}` header），也可以只有事件行；header 被跳过，
 * 事件按原顺序返回。`case.json` 的字段与类型都会校验，未知字段直接报错——断言名
 * 拼错时不能静默跳过。
 * @param dir - 用例目录。
 * @returns 加载好的用例。
 */
export async function loadCase(dir: string): Promise<EvalCase> {
  const name = basename(dir)
  const sessionFile = join(dir, 'session.jsonl')
  let text: string
  try {
    text = await readFile(sessionFile, 'utf8')
  } catch (error) {
    throw new Error(`case "${name}" has no readable session.jsonl at ${sessionFile}: ${messageOf(error)}`)
  }
  const events = parseEventLog(text, sessionFile)
  const manifest = await readCaseManifest(join(dir, 'case.json'))
  return Object.freeze({
    name: manifest.name ?? name,
    dir,
    sessionFile,
    events,
    ...(manifest.mode === undefined ? {} : { mode: manifest.mode }),
    ...(manifest.expect === undefined ? {} : { expect: manifest.expect }),
    ...(manifest.fault === undefined ? {} : { fault: manifest.fault }),
  })
}

/**
 * 执行一个夹具目录，返回可复现的用例结果。
 *
 * 顺序固定：加载 → 结构校验（`buildReplay()`）→ 没有断言时到此为止 → 在临时
 * home/cwd 上组最小 harness 执行 → 断言 → 拆除。任何一步失败都转成 `failures`，
 * 不抛出；用例目录不存在等读取错误也走 `failures` 的 `load:` 项。
 * @param dir - 用例目录，含 `session.jsonl`，可选 `case.json`。
 * @param options - 可选固定 home/cwd；省略时创建临时目录并在结束后删除。
 * @returns 用例结果；`produced` 给出实际轮数、回复、工具与错误。
 */
export async function runCase(dir: string, options: RunCaseOptions = {}): Promise<CaseResult> {
  const name = basename(dir)
  let evalCase: EvalCase
  try {
    evalCase = await loadCase(dir)
  } catch (error) {
    return caseResult(name, dir, [`load: ${messageOf(error)}`], undefined)
  }

  const structure = buildReplay(evalCase.events)
  // 夹具是手写/录制的对话事件，通常没有 request/header 与 request/snapshot；
  // `request/rebuild` 要求请求证据，那是会话回放的契约，不是用例结构的前提。
  // 其它 check（seq、工具配对、轮次闭合、可读性）仍然是结构校验。
  const hasRequestEvidence = evalCase.events.some(
    (event) => event.type === 'request/header' || event.type === 'request/snapshot',
  )
  const structureErrors = structure.checks
    .filter((check) => !check.ok)
    .filter((check) => hasRequestEvidence || check.id !== 'request/rebuild')
    .map((check) => `structure: ${check.id}: ${check.detail}`)
  if (structureErrors.length > 0) {
    return caseResult(evalCase.name, dir, structureErrors, undefined)
  }

  const plan = planRecording(evalCase.events)
  if (evalCase.expect === undefined && evalCase.fault === undefined) {
    // 只做结构校验：不启动 harness，因此没有任何副作用。
    const produced: CaseProduced = Object.freeze({
      turns: structure.turns.length,
      replies: Object.freeze(structure.turns.map((turn) => turn.reply)),
      tools: Object.freeze([...plan.toolNames]),
      outcomes: Object.freeze(structure.turns.map((turn) => turn.outcome)),
      errors: Object.freeze([]),
      toolResults: 0,
      providerCalls: 0,
    })
    return caseResult(evalCase.name, dir, [], produced)
  }

  const failures: string[] = []
  const counters: Counters = { calls: 0, toolResults: 0 }
  const producedEvents: RecordEvent[] = []
  const errors: string[] = []
  const ownedHome = options.home === undefined
  const ownedCwd = options.cwd === undefined
  const home = options.home ?? await mkdtemp(join(tmpdir(), 'harness-eval-home-'))
  const cwd = options.cwd ?? await mkdtemp(join(tmpdir(), 'harness-eval-cwd-'))
  const cleanup = async (): Promise<void> => {
    if (ownedHome) await rm(home, { recursive: true, force: true }).catch(() => {})
    if (ownedCwd) await rm(cwd, { recursive: true, force: true }).catch(() => {})
  }

  try {
    const harness = await createHarness({
      profile: EVAL_PROFILE,
      home,
      cwd,
      ...(evalCase.mode === undefined ? {} : { mode: evalCase.mode }),
      llmFactory: createScriptedProvider(plan, evalCase.fault, counters),
    })
    try {
      const recordId = harness.record.id
      harness.ctx.on('record/append', (record, event) => {
        if (record.id === recordId) producedEvents.push(event)
      })
      harness.ctx.on('agent/error', (_agent, error) => {
        errors.push(messageOf(error))
      })
      declareFixtureTools(harness.ctx.tools, harness.agent.agent.scopedTools, plan, counters)
      for (const input of plan.inputs) {
        harness.agent.send({ content: input })
        try {
          await harness.agent.whenIdle()
        } catch {
          // 该轮失败：不再喂后续输入，避免把故障之后的输入算成成功轮次。
          break
        }
      }
    } finally {
      await harness.dispose()
    }
  } catch (error) {
    failures.push(`execute: ${messageOf(error)}`)
  } finally {
    await cleanup()
  }

  const produced = summarizeProduced(producedEvents, errors, counters)
  if (evalCase.fault === undefined && produced.errors.length > 0) {
    failures.push(`execution: unexpected agent/error (no fault was declared): ${produced.errors[0] ?? ''}`)
  }
  if (evalCase.expect !== undefined) failures.push(...checkExpectation(evalCase.expect, produced))
  if (evalCase.fault !== undefined) failures.push(...checkFault(evalCase.fault, produced))
  return caseResult(evalCase.name, dir, failures, produced)
}

/**
 * 扫描一个夹具目录并逐个执行子目录里的用例。
 *
 * 目录本身就是一个用例（有 `session.jsonl` 或 `case.json`）时只跑它，否则只把
 * 「有 `session.jsonl` 或 `case.json`」的子目录当成用例，其它子目录跳过（夹具目录
 * 里放说明文件不该让整轮变红）。子目录按名字排序，结果顺序稳定。
 * @param dir - 夹具根目录，或单个用例目录。
 * @param options - 可选固定 home/cwd，原样传给每个用例。
 * @returns 汇总报告；目录不可读时抛出。
 */
export async function runFixtures(dir: string, options: RunCaseOptions = {}): Promise<EvalReport> {
  if (await hasCaseFiles(dir)) {
    const single = await runCase(dir, options)
    return Object.freeze({ dir, ok: single.ok, cases: Object.freeze([single]) })
  }
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    throw new Error(`eval: cannot read fixture directory "${dir}": ${messageOf(error)}`)
  }
  const names = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  const cases: CaseResult[] = []
  for (const name of names) {
    const child = join(dir, name)
    if (!(await hasCaseFiles(child))) continue
    cases.push(await runCase(child, options))
  }
  const frozenCases = Object.freeze(cases)
  return Object.freeze({
    dir,
    ok: frozenCases.every((entry) => entry.ok),
    cases: frozenCases,
  })
}

/**
 * 把一次夹具执行渲染成 CLI 文本。
 *
 * 首行是「目录 + 用例数 + 通过数 + 失败数」，之后每个用例一行 PASS/FAIL（带轮数、
 * step 数、工具数与模型调用数），失败项缩进列出完整原因。
 * @param report - {@link runFixtures} 的返回值。
 * @returns 多行文本，不含结尾换行。
 */
export function renderEvalReport(report: EvalReport): string {
  const passed = report.cases.filter((entry) => entry.ok).length
  const lines = [
    `eval ${report.dir}  cases=${report.cases.length}  pass=${passed}  fail=${report.cases.length - passed}`,
  ]
  if (report.cases.length === 0) lines.push('  (no cases)')
  for (const entry of report.cases) {
    const produced = entry.produced
    const facts = produced === undefined
      ? ''
      : `  turns=${produced.turns}`
        + `  tools=${produced.tools.length}  calls=${produced.providerCalls}`
    lines.push(`${entry.ok ? 'PASS' : 'FAIL'}  ${entry.name}${facts}`)
    for (const failure of entry.failures) lines.push(`  - ${failure}`)
  }
  return lines.join('\n')
}

/**
 * 解析录制文件的每一行。
 *
 * 第一行若是会话 header（`format: "new-harness.session"`）就跳过；其余每个非空行
 * 必须是一个带数值 `seq` 与非空 `type` 的 JSON 对象。空文件、坏 JSON、缺字段都会
 * 报出行号，结构性问题（seq 不递增、payload 为空等）留给 `buildReplay()`。
 * @param text - 文件文本。
 * @param file - 文件路径，只用于错误信息。
 * @returns 事件数组，顺序与文件一致。
 */
function parseEventLog(text: string, file: string): readonly RecordEvent[] {
  const events: RecordEvent[] = []
  const lines = text.split(/\r?\n/)
  let headerSeen = false
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]?.trim() ?? ''
    if (line === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      throw new Error(`${file} line ${index + 1} is not JSON: ${messageOf(error)}`)
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${file} line ${index + 1} is not a JSON object`)
    }
    const record = parsed as { format?: unknown; seq?: unknown; type?: unknown }
    if (!headerSeen && record.format === 'new-harness.session') {
      headerSeen = true
      continue
    }
    headerSeen = true
    if (typeof record.seq !== 'number' || !Number.isFinite(record.seq)) {
      throw new Error(`${file} line ${index + 1} has no numeric "seq"`)
    }
    if (typeof record.type !== 'string' || record.type === '') {
      throw new Error(`${file} line ${index + 1} has no non-empty "type"`)
    }
    events.push(parsed as RecordEvent)
  }
  if (events.length === 0) throw new Error(`${file} has no record events`)
  return Object.freeze(events)
}

/**
 * 读取可选的 `case.json` 并校验字段。
 *
 * 文件不存在时返回空对象；存在但读不动、不是对象、字段类型不对、或出现未知字段
 * 都抛错——断言拼错不该静默通过。
 * @param file - `case.json` 路径。
 * @returns 校验过的 name/expect/fault。
 */
async function readCaseManifest(file: string): Promise<{
  readonly name?: string
  readonly mode?: string
  readonly expect?: CaseExpectation
  readonly fault?: CaseFault
}> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    const code = (error as { code?: unknown }).code
    if (code === 'ENOENT') return {}
    throw new Error(`cannot read ${file}: ${messageOf(error)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`${file} is not JSON: ${messageOf(error)}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${file} must be a JSON object`)
  }
  const manifest = parsed as Record<string, unknown>
  for (const key of Object.keys(manifest)) {
    if (key !== 'name' && key !== 'mode' && key !== 'expect' && key !== 'fault') {
      throw new Error(`${file}: unknown field "${key}"; expected "name", "mode", "expect" or "fault"`)
    }
  }
  let name: string | undefined
  if (manifest.name !== undefined) {
    if (typeof manifest.name !== 'string' || manifest.name.trim() === '') {
      throw new Error(`${file}: "name" must be a non-empty string`)
    }
    name = manifest.name
  }
  let mode: string | undefined
  if (manifest.mode !== undefined) {
    if (typeof manifest.mode !== 'string' || manifest.mode.trim() === '') {
      throw new Error(`${file}: "mode" must be a non-empty string (an agent mode id)`)
    }
    mode = manifest.mode
  }
  return {
    ...(name === undefined ? {} : { name }),
    ...(mode === undefined ? {} : { mode }),
    ...(manifest.expect === undefined ? {} : { expect: readExpectation(manifest.expect, file) }),
    ...(manifest.fault === undefined ? {} : { fault: readFault(manifest.fault, file) }),
  }
}

/**
 * 校验 `expect` 块。
 * @param value - `case.json.expect` 的原始值。
 * @param file - `case.json` 路径，只用于错误信息。
 * @returns 校验过的期望。
 */
function readExpectation(value: unknown, file: string): CaseExpectation {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${file}: "expect" must be an object`)
  }
  const expect = value as Record<string, unknown>
  for (const key of Object.keys(expect)) {
    if (
      key !== 'turns'
      && key !== 'tools'
      && key !== 'replies'
    ) {
      throw new Error(
        `${file}: unknown expect field "${key}"; expected "turns", "tools" or "replies"`,
      )
    }
  }
  let turns: number | undefined
  if (expect.turns !== undefined) {
    if (typeof expect.turns !== 'number' || !Number.isInteger(expect.turns) || expect.turns < 0) {
      throw new Error(`${file}: "expect.turns" must be a non-negative integer`)
    }
    turns = expect.turns
  }
  const tools = readStringArray(expect.tools, `${file}: "expect.tools"`)
  const replies = readStringArray(expect.replies, `${file}: "expect.replies"`)
  return Object.freeze({
    ...(turns === undefined ? {} : { turns }),
    ...(tools === undefined ? {} : { tools }),
    ...(replies === undefined ? {} : { replies }),
  })
}

/**
 * 校验 `fault` 块。
 * @param value - `case.json.fault` 的原始值。
 * @param file - `case.json` 路径，只用于错误信息。
 * @returns 校验过的故障注入。
 */
function readFault(value: unknown, file: string): CaseFault {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${file}: "fault" must be an object`)
  }
  const fault = value as Record<string, unknown>
  for (const key of Object.keys(fault)) {
    if (key !== 'call' && key !== 'kind') {
      throw new Error(`${file}: unknown fault field "${key}"; expected "call" or "kind"`)
    }
  }
  if (typeof fault.call !== 'number' || !Number.isInteger(fault.call) || fault.call < 1) {
    throw new Error(`${file}: "fault.call" must be a positive integer`)
  }
  if (fault.kind !== 'throw' && fault.kind !== 'abort') {
    throw new Error(`${file}: "fault.kind" must be "throw" or "abort"`)
  }
  return Object.freeze({ call: fault.call, kind: fault.kind })
}

/**
 * 校验一个可选的字符串数组字段。
 * @param value - 字段原始值。
 * @param label - 错误信息里的字段名。
 * @returns 校验过的字符串数组；字段缺省时为 undefined。
 */
function readStringArray(value: unknown, label: string): readonly string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new Error(`${label} must be an array of strings`)
  }
  return Object.freeze([...value])
}

/**
 * 从录制事件抽出执行计划。
 *
 * `turn/start` 给输入，`assistant/message` 给每次调用的回复，`tool/result` 按
 * `callId` 给工具结果；token 用量只从 `assistant/attempt` 取——每次真实 provider
 * 调用一条，成功的那条对应随后的一条回复，按调用顺序配对。事件形状已在结构校验里
 * 过了一遍；这里对缺字段做宽松兜底，让缺字段的录制表现为「没有回复/没有用量」而
 * 不是崩溃。
 * @param events - 已通过结构校验的录制事件。
 * @returns 执行计划。
 */
function planRecording(events: readonly RecordEvent[]): RecordingPlan {
  const inputs: string[] = []
  const replies: RecordedReply[] = []
  const calls: RecordedCall[] = []
  const results = new Map<string, RecordedResult>()
  const toolNames: string[] = []
  /** 已录制、尚未配对的成功调用用量，按出现顺序；值是这次调用的 usage 或 undefined。 */
  const attemptUsages: Array<RecordedReply['usage']> = []
  for (const event of events) {
    if (event.type === 'turn/start') {
      const data = event.data as { input?: unknown }
      inputs.push(typeof data.input === 'string' ? data.input : '')
      continue
    }
    if (event.type === 'assistant/attempt') {
      const data = event.data as {
        outcome?: unknown
        usage?: { inputTokens?: unknown; outputTokens?: unknown }
      }
      // 失败/取消的尝试也花了 token，但它们没有对应的回复可回放；这里只为成功
      // 的调用配对用量。
      if (data.outcome !== 'completed') continue
      const usage = data.usage
      const usable = usage !== undefined
        && typeof usage.inputTokens === 'number'
        && typeof usage.outputTokens === 'number'
      attemptUsages.push(usable && usage !== undefined
        ? { inputTokens: usage.inputTokens as number, outputTokens: usage.outputTokens as number }
        : undefined)
      continue
    }
    if (event.type === 'assistant/message') {
      const data = event.data as {
        content?: unknown
        toolCalls?: readonly { callId?: unknown; name?: unknown; arguments?: unknown }[]
      }
      const toolCalls: ToolCall[] = []
      for (const call of data.toolCalls ?? []) {
        const callId = typeof call.callId === 'string' ? call.callId : ''
        const name = typeof call.name === 'string' ? call.name : ''
        const args = typeof call.arguments === 'string' ? call.arguments : '{}'
        if (name === '') continue
        const recorded: RecordedCall = { callId, name, arguments: args }
        calls.push(recorded)
        toolCalls.push({ callId, name, arguments: args })
        if (!toolNames.includes(name)) toolNames.push(name)
      }
      const usage = attemptUsages.shift()
      replies.push({
        content: typeof data.content === 'string' ? data.content : '',
        toolCalls,
        ...(usage === undefined ? {} : { usage }),
      })
      continue
    }
    if (event.type === 'tool/result') {
      const data = event.data as { callId?: unknown; content?: unknown; isError?: unknown }
      if (typeof data.callId !== 'string') continue
      results.set(data.callId, {
        content: typeof data.content === 'string' ? data.content : '',
        isError: data.isError === true,
      })
    }
  }
  return Object.freeze({
    inputs: Object.freeze(inputs),
    replies: Object.freeze(replies),
    calls: Object.freeze(calls),
    results,
    toolNames: Object.freeze(toolNames),
  }) as RecordingPlan
}

/**
 * 建脚本化 provider：第 N 次 `stream()` 回放录制里第 N 条 assistant 消息。
 *
 * 调用序号在工厂闭包外累计，因为注册表每次调用都重新构建一次 provider。故障注入
 * 命中第 N 次调用时抛 `LlmProviderError`（`throw`）或发一条 `aborted` 终止事件
 * （`abort`）；录制不够用时抛错而不是猜一个回复。
 * @param plan - 执行计划。
 * @param fault - 可选的故障注入。
 * @param counters - 共享计数器。
 * @returns provider 工厂。
 */
function createScriptedProvider(
  plan: RecordingPlan,
  fault: CaseFault | undefined,
  counters: Counters,
): ProviderFactory {
  const provider: LlmProvider = {
    async *stream(): AsyncGenerator<StreamEvent> {
      counters.calls += 1
      const call = counters.calls
      if (fault !== undefined && fault.call === call) {
        if (fault.kind === 'throw') {
          throw new LlmProviderError('PROVIDER_ERROR', `eval fault: injected throw on model call ${call}`)
        }
        yield { type: 'aborted', code: 'ABORTED', message: `eval fault: injected abort on model call ${call}` }
        return
      }
      const reply = plan.replies[call - 1]
      if (reply === undefined) {
        throw new LlmProviderError(
          'PROVIDER_ERROR',
          `eval: the recording has ${plan.replies.length} assistant message(s) but the harness made model call ${call}`,
        )
      }
      if (reply.content !== '') yield { type: 'text-delta', text: reply.content }
      for (const toolCall of reply.toolCalls) {
        yield {
          type: 'tool-call',
          callId: toolCall.callId,
          name: toolCall.name,
          arguments: toolCall.arguments,
        }
      }
      yield {
        type: 'done',
        finishReason: reply.toolCalls.length > 0 ? 'tool-calls' : 'stop',
        ...(reply.usage === undefined ? {} : { usage: reply.usage }),
      }
    },
  }
  return () => provider
}

/**
 * 在 harness 上声明夹具里出现的工具，executor 只回放录制结果。
 *
 * 优先声明到 agent 的 scoped 视图（与 loop 解析工具时用的 scope 一致），没有时退回
 * 根注册表。executor 不做任何真实动作：按「工具名 + 解析后的参数」匹配录制里的
 * 调用，命中就返回录制的 `content/isError`；没有录制结果时返回 `isError: true`。
 * @param root - 根工具注册表。
 * @param scoped - agent 的 scoped 工具视图；没有时省略。
 * @param plan - 执行计划。
 * @param counters - 共享计数器；executor 每被调用一次加一。
 */
function declareFixtureTools(
  root: { declare(definition: ToolDefinition, options?: { scope?: string }): () => void },
  scoped: { declare(definition: ToolDefinition): () => void } | undefined,
  plan: RecordingPlan,
  counters: Counters,
): void {
  const used = new Set<string>()
  for (const name of plan.toolNames) {
    const definition: ToolDefinition = {
      name,
      description: `Replayed fixture tool "${name}": returns the recorded tool/result and performs no real action.`,
      parameters: { type: 'object' },
      execute: (input) => {
        counters.toolResults += 1
        const call = takeRecordedCall(plan.calls, used, name, input)
        if (call === undefined) {
          return { content: `eval: no recorded tool call for "${name}"`, isError: true }
        }
        const recorded = plan.results.get(call.callId)
        if (recorded === undefined) {
          return {
            content: `eval: no recorded tool/result for "${name}" (call ${call.callId})`,
            isError: true,
          }
        }
        return recorded
      },
    }
    if (scoped !== undefined) scoped.declare(definition)
    else root.declare(definition)
  }
}

/**
 * 从录制里取一条还未消费的调用：优先同名且参数等价的，退而取同名第一条。
 * @param calls - 录制里的全部工具调用，按顺序。
 * @param used - 已被消费的 callId 集合。
 * @param name - 本次执行的工具名。
 * @param input - 工具收到的已解析参数。
 * @returns 匹配到的调用；没有同名未消费调用时为 undefined。
 */
function takeRecordedCall(
  calls: readonly RecordedCall[],
  used: Set<string>,
  name: string,
  input: unknown,
): RecordedCall | undefined {
  const wanted = canonicalJson(input)
  const candidates = calls.filter((call) => !used.has(call.callId) && call.name === name)
  const exact = candidates.find((call) => canonicalJson(parseArguments(call.arguments)) === wanted)
  const chosen = exact ?? candidates[0]
  if (chosen !== undefined) used.add(chosen.callId)
  return chosen
}

/**
 * 解析录制里的工具参数文本；坏 JSON 退化成 undefined。
 * @param text - 原始 JSON 文本。
 * @returns 解析结果或 undefined。
 */
function parseArguments(text: string): unknown {
  try {
    return JSON.parse(text === '' ? '{}' : text)
  } catch {
    return undefined
  }
}

/**
 * 把值序列化成按键排序的稳定 JSON，用于比较工具参数。
 * @param value - 任意 JSON 值。
 * @returns 稳定序列化文本。
 */
function canonicalJson(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined'
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`
}

/**
 * 把新写下的事件压成可断言的事实。
 *
 * 轮次按 `turn/start` 计数；每轮最终 assistant 文本取该轮最后一条
 * `assistant/message`；工具名按 `assistant/message.toolCalls` 的请求顺序追加；
 * 轮次结果取 `turn/end.outcome`，未收尾的轮留 undefined。
 * @param events - 执行期间新写下的 record 事件。
 * @param errors - `agent/error` 的消息。
 * @param counters - provider 与 executor 的计数。
 * @returns 实际跑出来的事实。
 */
function summarizeProduced(
  events: readonly RecordEvent[],
  errors: readonly string[],
  counters: Counters,
): CaseProduced {
  let turns = 0
  const replies: (string | undefined)[] = []
  const outcomes: (string | undefined)[] = []
  const tools: string[] = []
  for (const event of events) {
    if (event.type === 'turn/start') {
      turns += 1
      replies.push(undefined)
      outcomes.push(undefined)
      continue
    }
    if (turns === 0) continue
    if (event.type === 'assistant/message') {
      const data = event.data as {
        content?: unknown
        toolCalls?: readonly { name?: unknown }[]
      }
      replies[turns - 1] = typeof data.content === 'string' ? data.content : ''
      for (const call of data.toolCalls ?? []) {
        if (typeof call.name === 'string') tools.push(call.name)
      }
      continue
    }
    if (event.type === 'turn/end') {
      const data = event.data as { outcome?: unknown }
      outcomes[turns - 1] = typeof data.outcome === 'string' ? data.outcome : 'unknown'
    }
  }
  return Object.freeze({
    turns,
    replies: Object.freeze(replies),
    tools: Object.freeze(tools),
    outcomes: Object.freeze(outcomes),
    errors: Object.freeze([...errors]),
    toolResults: counters.toolResults,
    providerCalls: counters.calls,
  })
}

/**
 * 按 `expect` 断言执行结果。
 *
 * 每一项失败都带断言名与期望/实际；`replies` 按轮次给出行号（`turn N`），
 * `steps` 按 `turn N` 分组给出该轮的完整序列对照与逐位差异。
 * @param expect - 用例的期望。
 * @param produced - 实际事实。
 * @returns 失败项；全部满足时为空数组。
 */
function checkExpectation(expect: CaseExpectation, produced: CaseProduced): string[] {
  const failures: string[] = []
  if (expect.turns !== undefined && expect.turns !== produced.turns) {
    failures.push(`expect.turns: expected ${expect.turns} turn(s), got ${produced.turns}`)
  }
  if (expect.tools !== undefined) {
    const expected = expect.tools
    const same = expected.length === produced.tools.length
      && expected.every((name, index) => produced.tools[index] === name)
    if (!same) {
      failures.push(
        `expect.tools: expected [${expected.join(', ')}], got [${produced.tools.join(', ')}]`,
      )
    }
  }
  if (expect.replies !== undefined) {
    const expected = expect.replies
    if (expected.length !== produced.turns) {
      failures.push(
        `expect.replies: expected ${expected.length} reply/replies, got ${produced.turns} turn(s)`,
      )
    }
    const shared = Math.min(expected.length, produced.turns)
    for (let index = 0; index < shared; index += 1) {
      const actual = produced.replies[index]
      if (actual === expected[index]) continue
      failures.push(
        `expect.replies[turn ${index + 1}]: expected ${quoteExpected(expected[index])}, got ${quoteActual(actual)}`,
      )
    }
  }
  return failures
}

/**
 * 断言故障注入没有被吞掉。
 *
 * 三条证据缺一不可：注入的那次调用真的发生了、它以 `agent/error` 暴露出来、该轮
 * 以声明的失败形态收尾（`throw` → `failed`，`abort` → `cancelled`）。任何一条
 * 不成立都点名「第几次调用 / 哪一轮 / 期望 vs 实际」。
 * @param fault - 用例声明的故障注入。
 * @param produced - 实际事实。
 * @returns 失败项；故障被正确暴露时为空数组。
 */
function checkFault(fault: CaseFault, produced: CaseProduced): string[] {
  const failures: string[] = []
  const expectedOutcome = fault.kind === 'throw' ? 'failed' : 'cancelled'
  if (produced.providerCalls < fault.call) {
    failures.push(
      `fault: declared ${fault.kind} on model call ${fault.call} but only ${produced.providerCalls} call(s) were made`,
    )
  }
  if (produced.errors.length === 0) {
    failures.push(
      `fault: injected ${fault.kind} on model call ${fault.call} never surfaced as agent/error (silent success)`,
    )
  }
  const outcome = produced.outcomes[produced.turns - 1]
  if (produced.turns === 0) {
    failures.push(`fault: injected ${fault.kind} on model call ${fault.call} but no turn was executed`)
  } else if (outcome !== expectedOutcome) {
    const actual = outcome === undefined ? '(no turn/end)' : `"${outcome}"`
    failures.push(
      `fault: injected ${fault.kind} on model call ${fault.call} was not surfaced: expected turn ${produced.turns} to end "${expectedOutcome}", got ${actual}`,
    )
  }
  return failures
}

/**
 * 组一个冻结的用例结果。
 * @param name - 用例名。
 * @param dir - 用例目录。
 * @param failures - 失败项。
 * @param produced - 实际事实；没有执行时为 undefined。
 * @returns 冻结的结果对象。
 */
function caseResult(
  name: string,
  dir: string,
  failures: readonly string[],
  produced: CaseProduced | undefined,
): CaseResult {
  const frozen = Object.freeze([...failures])
  return Object.freeze({
    name,
    dir,
    ok: frozen.length === 0,
    failures: frozen,
    ...(produced === undefined ? {} : { produced }),
  })
}

/**
 * 判断子目录里有没有用例文件。
 * @param dir - 子目录。
 * @returns 有 `session.jsonl` 或 `case.json` 时为 true。
 */
async function hasCaseFiles(dir: string): Promise<boolean> {
  for (const file of ['session.jsonl', 'case.json']) {
    const found = await stat(join(dir, file)).then((info) => info.isFile()).catch(() => false)
    if (found) return true
  }
  return false
}

/**
 * 把期望文本包成可读的引号形式。
 * @param text - 期望的文本。
 * @returns `"..."`。
 */
function quoteExpected(text: string | undefined): string {
  return JSON.stringify(text ?? '')
}

/**
 * 把实际文本包成可读形式；缺失时给出明确说明而不是空串。
 * @param text - 实际文本。
 * @returns `"..."` 或 `(no assistant reply)`。
 */
function quoteActual(text: string | undefined): string {
  return text === undefined ? '(no assistant reply)' : JSON.stringify(text)
}
