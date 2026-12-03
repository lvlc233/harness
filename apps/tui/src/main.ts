#!/usr/bin/env node
/**
 * `new-harness-tui`：全屏终端入口。
 *
 * 组装仍然交给 `@new-harness/base`；这里只做选项解析、profile/settings 优先级、
 * 事件订阅、界面生命周期与审批应答。界面状态机在 `app.ts`，帧内容在 `render.ts`，
 * 终端 I/O 在 `terminal.ts`。
 *
 * 退出路径只有一条：`runTui()` 的 `finally` 先恢复终端（alternate screen / raw
 * mode），再 `dispose()` 一次 harness。非 TTY（CI、管道）时不进界面，直接给出
 * 明确错误并以退出码 2 结束，不会等一个永远不来的按键。
 *
 * @module @new-harness/tui/main
 */

import { resolve } from 'node:path'
import { stderr, stdin, stdout } from 'node:process'
import { createHarness, DEFAULT_ROUTE } from '@new-harness/base'
import type { Harness, HarnessOptions } from '@new-harness/base'
import { resolveHarnessHome } from '@new-harness/home-paths'
import { getPreset } from '@new-harness/preset'
import {
  DEFAULT_PROFILE_NAME,
  loadProfile,
  profileDataHome,
  rowsToOptions,
} from '@new-harness/profile'
import type { ProfileRoute, ResolvedProfile } from '@new-harness/profile'
import { loadSettings } from '@new-harness/settings'
import type { Settings } from '@new-harness/settings'
import { initialState, reduce } from './app.ts'
import type { ApprovalPrompt, TuiAction, TuiEffect, TuiState } from './app.ts'
import { renderFrame } from './render.ts'
import { RealTerminal } from './terminal.ts'
import type { Terminal } from './terminal.ts'

/**
 * 把任意错误压成一行可读文本。
 * @param error - 捕获到的值。
 * @returns 错误消息或字符串化结果。
 */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 命令行选项；只认最小的一组，其余设置继续走 profile/settings。 */
export interface TuiArgs {
  /** base home（`profiles/` 的容器）。 */
  readonly home?: string
  /** 工具工作目录。 */
  readonly cwd?: string
  /** 能力 profile 名。 */
  readonly profile?: string
  /** 要打开或创建的会话 id。 */
  readonly session?: string
  /** 是否恢复最近一条会话。 */
  readonly resume: boolean
  /** 是否免审批放行 shell 命令。 */
  readonly yes: boolean
  /** 是否只打印帮助。 */
  readonly help: boolean
}

/** 帮助正文。 */
const USAGE = `new-harness-tui [options]

  --home <dir>      base harness home (default .harness)
  --cwd <dir>       working directory for tools
  --profile <name>  capability profile from <home>/profiles/<name>/profile.json
  --session <id>    open or create that session
  --resume          resume the most recently updated session
  --yes             allow shell commands without asking
  --help, -h        print this help

The TUI needs an interactive terminal (raw mode). For pipes and CI use \`npm run chat\`.
Keys: Enter send · PgUp/PgDn scroll · Ctrl-C cancel/quit · q quit · y/n answer approvals.
`

/**
 * 取一个选项的值；缺值或下一个参数又是选项时报错。
 * @param argv - 原始参数。
 * @param index - 选项所在下标。
 * @returns 选项值。
 */
function valueAt(argv: readonly string[], index: number): string {
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('-')) {
    throw new Error(`missing value for ${argv[index] ?? ''}`)
  }
  return value
}

/**
 * 解析命令行；未知参数直接报错，不静默忽略。
 * @param argv - 去掉 `node`/脚本名之后的参数。
 * @returns 解析后的选项。
 */
export function parseArgs(argv: readonly string[]): TuiArgs {
  let home: string | undefined
  let cwd: string | undefined
  let profile: string | undefined
  let session: string | undefined
  let resume = false
  let yes = false
  let help = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ''
    if (arg === '--home') {
      home = valueAt(argv, index)
      index += 1
    } else if (arg === '--cwd') {
      cwd = valueAt(argv, index)
      index += 1
    } else if (arg === '--profile') {
      profile = valueAt(argv, index)
      index += 1
    } else if (arg === '--session') {
      session = valueAt(argv, index)
      index += 1
    } else if (arg === '--resume') {
      resume = true
    } else if (arg === '--yes') {
      yes = true
    } else if (arg === '--help' || arg === '-h') {
      help = true
    } else {
      throw new Error(`unknown argument "${arg}"`)
    }
  }
  return {
    ...(home === undefined ? {} : { home }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(profile === undefined ? {} : { profile }),
    ...(session === undefined ? {} : { session }),
    resume,
    yes,
    help,
  }
}

/** 判断 stdin/stdout 是否能进 raw mode；两个流都必须是 TTY。 */
export interface TtyProbe {
  /** `stdin.isTTY`；管道与 CI 下是 undefined。 */
  readonly stdinTTY: boolean | undefined
  /** `stdout.isTTY`；重定向时是 undefined。 */
  readonly stdoutTTY: boolean | undefined
}

/**
 * 非交互环境下的错误文本；能交互时返回 undefined。
 * @param probe - stdin/stdout 的 TTY 状态。
 * @returns 提供给用户的一行说明，或 undefined。
 */
export function nonTtyMessage(probe: TtyProbe): string | undefined {
  if (probe.stdinTTY === true && probe.stdoutTTY === true) return undefined
  return 'requires an interactive terminal: stdin and stdout must both be a TTY (raw mode is unavailable). '
    + 'For pipes and CI use `npm run chat` instead.'
}

/**
 * 解析最终路由：显式 settings 优先，其次 profile route，最后 createHarness 缺省。
 *
 * 与 `apps/cli/src/harness-options.ts` 同一套优先级：settings 的 provider/model
 * 相当于显式 flag；显式 preset 在场时 profile route 让位，由 preset 决定模型；
 * 等于缺省的 profile route 不传下去，避免挡住 preset 自带的模型。
 * @param provider - settings 里的 provider。
 * @param model - settings 里的模型。
 * @param preset - 最终 preset 名。
 * @param profileRoute - profile 的 route 行。
 * @returns 要传给 createHarness 的 route；交给缺省时为 undefined。
 */
function resolveRoute(
  provider: string | undefined,
  model: string | undefined,
  preset: string | undefined,
  profileRoute: ProfileRoute | undefined,
): HarnessOptions['route'] {
  if (provider !== undefined || model !== undefined) {
    return {
      provider: provider ?? profileRoute?.provider ?? DEFAULT_ROUTE.provider,
      model: model ?? profileRoute?.model ?? DEFAULT_ROUTE.model,
    }
  }
  if (preset !== undefined || profileRoute === undefined) return undefined
  if (
    profileRoute.provider === DEFAULT_ROUTE.provider
    && profileRoute.model === DEFAULT_ROUTE.model
  ) {
    return undefined
  }
  return { provider: profileRoute.provider, model: profileRoute.model }
}

/**
 * 合成 `createHarness` 的选项。
 *
 * 优先级：显式 flag（只有 `--cwd`）> `<home>/settings.json` > profile 行 >
 * createHarness 缺省。profile 行映射成能力选项，route/generation 单独算，避免
 * 展开时把 preset 的选择盖掉。
 * @param args - 命令行选项。
 * @param home - profile 数据根。
 * @param settings - `<home>/settings.json`。
 * @param resolved - 已解析的 profile。
 * @returns createHarness 的选项；不包含 approve。
 */
export function harnessOptions(
  args: TuiArgs,
  home: string,
  settings: Settings,
  resolved: ResolvedProfile,
): HarnessOptions {
  const capabilities = rowsToOptions(resolved.rows)
  const { route: profileRoute, generation, ...profileCapabilities } = capabilities
  const preset = settings.preset ?? capabilities.preset
  const route = resolveRoute(settings.provider, settings.model, preset, profileRoute)
  const cwd = args.cwd ?? settings.cwd
  return {
    profile: resolved,
    ...profileCapabilities,
    ...(route === undefined ? {} : { route }),
    ...(generation === undefined ? {} : { generation }),
    ...(cwd === undefined ? {} : { cwd }),
    home,
    ...(preset === undefined ? {} : { preset }),
    ...(args.session === undefined ? {} : { sessionId: args.session }),
    ...(args.resume ? { resume: true } : {}),
  }
}

/**
 * 算出 header 要展示的 provider/model。
 *
 * 显式 route 优先；preset 自己声明了模型时以 preset 为准，否则是缺省路由。
 * 读不到 preset 文件时回落到缺省值——真正的错误由 `createHarness` 抛出。
 * @param route - 组装选项里的 route。
 * @param preset - preset 名。
 * @param home - profile 数据根。
 * @returns 展示用的 provider 与模型。
 */
async function displayedRoute(
  route: HarnessOptions['route'],
  preset: string | undefined,
  home: string,
): Promise<{ readonly provider: string; readonly model: string }> {
  if (route !== undefined) return route
  if (preset === undefined) return DEFAULT_ROUTE
  try {
    const loaded = await getPreset(home, preset)
    return {
      provider: loaded.provider ?? DEFAULT_ROUTE.provider,
      model: loaded.model ?? DEFAULT_ROUTE.model,
    }
  } catch {
    return DEFAULT_ROUTE
  }
}

/** 交给 `createHarness` 的审批函数；与 `HarnessOptions['approve']` 的结构一致。 */
export type TuiApprover = (request: {
  /** 要执行的命令原文。 */
  readonly command: string
  /** 执行目录。 */
  readonly cwd: string
}) => Promise<boolean>

/** `runTui()` 的选项。 */
export interface TuiRunOptions {
  /** 终端实现；测试传 FakeTerminal。 */
  readonly terminal: Terminal
  /**
   * 建 harness 的工厂；`runTui` 先拿到 `approve` 再调用它，因此审批回调在
   * harness 组装期就存在。
   */
  readonly createHarness: (approve: TuiApprover) => Promise<Harness>
  /** 工具工作目录，只用于展示与 tool 卡片。 */
  readonly cwd: string
  /** header 展示的 provider。 */
  readonly provider: string
  /** header 展示的模型。 */
  readonly model: string
  /** header 展示的 agent 模式名。 */
  readonly mode: string
  /** 为 true 时审批直接放行、不出提示行。 */
  readonly yes: boolean
  /** 是否输出 ANSI 样式；默认 true。 */
  readonly color?: boolean
}

/** 一次已登记、尚未应答的审批；按到达顺序排队，界面只显示队首。 */
interface PendingApproval {
  /** 请求 id。 */
  readonly id: string
  /** 展示与应答共用的请求。 */
  readonly request: ApprovalPrompt
  /** 应答时把决定交回工具。 */
  readonly resolve: (allow: boolean) => void
}

/**
 * 跑一次全屏 TUI，直到用户退出或收到信号。
 *
 * 生命周期：建 harness → 进入全屏 → 建初始状态、挂事件、首帧 → 等退出 →
 * `finally` 恢复终端并 `dispose()` 一次 harness。审批回调在这里实现：`--yes`
 * 直接放行，否则把请求推进状态机并等 y/N；取消、退出、dispose 都会把未决
 * 审批解析成拒绝，避免工具永远等一个不会来的应答。
 * @param options - 终端、组装工厂与展示信息。
 * @returns 进程退出码；正常退出是 0。
 */
export async function runTui(options: TuiRunOptions): Promise<number> {
  const terminal = options.terminal
  const color = options.color !== false

  let state: TuiState | undefined
  let harness: Harness | undefined
  let entered = false
  let finished = false
  let approvalSeq = 0
  // 同一批 tool-call 可以并行执行、各自请求审批，所以这里要排队而不是只留一个槽。
  const pendingApprovals: PendingApproval[] = []
  let resolveExit: (() => void) | undefined
  // 退出信号可能在组装 harness 期间到达（那时 raw mode 还没开，Ctrl-C 是 SIGINT），
  // 所以退出的 promise 必须在第一个 await 之前就存在，否则会漏掉这次请求。
  const exited = new Promise<void>((resolveExited) => {
    resolveExit = resolveExited
  })

  function draw(): void {
    if (finished || state === undefined) return
    const size = terminal.size()
    // 光标归位由 Terminal 实现负责，这里只给整帧。
    terminal.write(renderFrame(state, { cols: size.cols, rows: size.rows, color }))
  }

  function requestExit(): void {
    if (finished) return
    finished = true
    if (state !== undefined) state = { ...state, exiting: true }
    resolveExit?.()
  }

  /** 把队首未决审批显示到状态机；队列空时什么都不做。 */
  function showNextApproval(): void {
    const next = pendingApprovals[0]
    if (next === undefined) return
    update({ type: 'approval-request', request: next.request })
  }

  function denyPending(): void {
    const waiting = pendingApprovals.splice(0)
    for (const approval of waiting) approval.resolve(false)
  }

  function settleApproval(id: string, allow: boolean): void {
    const index = pendingApprovals.findIndex((approval) => approval.id === id)
    if (index >= 0) {
      const [settled] = pendingApprovals.splice(index, 1)
      settled?.resolve(allow)
    }
    // 应答后让下一个请求接手审批行；reduce 已经把上一个清掉了。
    showNextApproval()
  }

  function handleEffect(effect: TuiEffect): void {
    if (effect.type === 'exit') {
      requestExit()
      return
    }
    if (effect.type === 'approval') {
      settleApproval(effect.id, effect.allow)
      return
    }
    if (effect.type === 'cancel') {
      // 先拒掉未决审批再取消：否则工具会卡在等应答上，轮次收不了尾。
      denyPending()
      harness?.agent.cancel({ kind: 'user' })
      return
    }
    void runTurn(effect.text)
  }

  function update(action: TuiAction): void {
    if (finished || state === undefined) return
    const result = reduce(state, action)
    const changed = result.state !== state
    state = result.state
    if (result.effect !== undefined) handleEffect(result.effect)
    if (changed) draw()
  }

  async function runTurn(text: string): Promise<void> {
    const target = harness
    if (target === undefined) return
    try {
      target.agent.send({ content: text })
      await target.agent.whenIdle()
    } catch (error) {
      update({ type: 'error', message: describe(error) })
    } finally {
      update({ type: 'done' })
    }
  }

  async function approve(request: { readonly command: string; readonly cwd: string }): Promise<boolean> {
    if (options.yes) return true
    // 退出过程中工具仍可能在跑：直接拒绝，避免把 promise 推进一个没人应答的队列。
    if (finished || state === undefined) return false
    const id = `approval-${++approvalSeq}`
    return await new Promise<boolean>((resolve) => {
      pendingApprovals.push({
        id,
        request: { id, command: request.command, cwd: request.cwd },
        resolve,
      })
      // 只有队首占用审批行；后面的等前一个应答后再显示。
      if (pendingApprovals.length === 1) showNextApproval()
    })
  }

  /**
   * 把当前 harness 的事件接到状态机上；只认本会话 record 的事件。
   * @param target - 刚建好的 harness。
   */
  function bindHarness(target: Harness): void {
    target.ctx.on('loop/delta', (_agent, text) => {
      update({ type: 'delta', text })
    })
    target.ctx.on('record/append', (record, event) => {
      if (record.id !== target.record.id) return
      if (event.type === 'assistant/message') {
        const data = event.data as {
          content?: unknown
          toolCalls?: readonly { callId?: unknown; name?: unknown; arguments?: unknown }[]
        }
        const toolCalls = (data.toolCalls ?? []).flatMap((call) => (
          typeof call.callId === 'string' && typeof call.name === 'string'
            ? [{
              callId: call.callId,
              name: call.name,
              arguments: typeof call.arguments === 'string' ? call.arguments : '',
            }]
            : []
        ))
        update({
          type: 'message',
          text: typeof data.content === 'string' ? data.content : '',
          toolCalls,
        })
        return
      }
      if (event.type === 'tool/result') {
        const data = event.data as { callId?: unknown; content?: unknown; isError?: unknown }
        update({
          type: 'tool-result',
          callId: typeof data.callId === 'string' ? data.callId : '',
          content: typeof data.content === 'string' ? data.content : '',
          isError: data.isError === true,
        })
      }
    })
    target.ctx.on('agent/error', (_agent, error) => {
      update({ type: 'error', message: describe(error) })
    })
  }

  const offKey = terminal.onKey((key) => {
    update({ type: 'key', key })
  })
  const offResize = terminal.onResize((size) => {
    update({ type: 'resize', cols: size.cols, rows: size.rows })
  })
  const onSignal = (): void => {
    requestExit()
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  try {
    const created = await options.createHarness(approve)
    harness = created
    // 组装期间已经收到退出请求：不进入全屏，直接交给 finally 恢复/释放。
    if (finished) return 0
    terminal.enter()
    entered = true
    state = initialState({
      sessionId: created.sessionId,
      home: created.home,
      cwd: options.cwd,
      provider: options.provider,
      model: options.model,
      mode: options.mode,
      cols: terminal.size().cols,
      rows: terminal.size().rows,
    })
    bindHarness(created)
    for (const warning of created.llmWarnings) update({ type: 'notice', text: warning })
    for (const warning of created.composeWarnings) update({ type: 'notice', text: warning })
    for (const plugin of created.plugins) {
      if (plugin.error !== undefined) update({ type: 'notice', text: `plugin ${plugin.name}: ${plugin.error}` })
    }
    draw()
    await exited
    return 0
  } finally {
    finished = true
    offKey()
    offResize()
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    denyPending()
    if (entered) terminal.exit()
    if (harness !== undefined) await harness.dispose()
  }
}

/**
 * 入口：解析选项、装载 profile/settings、组装 harness 并跑界面。
 * @returns 进程退出时 resolve。
 */
async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    stdout.write(USAGE)
    return
  }
  // 非 TTY 直接失败：没有 raw mode，等按键会挂到进程被杀。
  const problem = nonTtyMessage({ stdinTTY: stdin.isTTY, stdoutTTY: stdout.isTTY })
  if (problem !== undefined) {
    stderr.write(`new-harness-tui: ${problem}\n`)
    process.exitCode = 2
    return
  }

  const baseHome = args.home ?? resolveHarnessHome()
  const profileName = args.profile ?? DEFAULT_PROFILE_NAME
  const dataHome = profileDataHome(baseHome, profileName)
  const profile = await loadProfile(baseHome, profileName)
  for (const warning of profile.warnings) stderr.write(`profile: ${warning}\n`)
  const settings = await loadSettings(dataHome)
  const options = harnessOptions(args, dataHome, settings, profile)
  const route = await displayedRoute(
    options.route,
    options.preset,
    dataHome,
  )
  const terminal = new RealTerminal()
  const code = await runTui({
    terminal,
    createHarness: async (approve) => await createHarness({ ...options, approve }),
    cwd: options.cwd ?? process.cwd(),
    provider: route.provider,
    model: route.model,
    mode: options.preset ?? 'default',
    yes: args.yes,
    color: process.env.NO_COLOR === undefined,
  })
  process.exitCode = code
}

// 只有被当成脚本执行时才启动；测试 import 这个文件不会建 harness。
if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) {
  try {
    await main()
  } catch (error) {
    stderr.write(`new-harness-tui: ${describe(error)}\n`)
    process.exitCode = 1
  }
}
