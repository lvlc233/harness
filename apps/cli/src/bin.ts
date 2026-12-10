#!/usr/bin/env node
/**
 * new-harness CLI：一个最小的单 agent 聊天入口。
 *
 * 组装全部交给 `@new-harness/base`；这里只做参数、REPL、事件展示与退出。
 *
 * @module @new-harness/cli/bin
 */

import { existsSync } from 'node:fs'
import { rm, stat, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { join } from 'node:path'
import { Context } from 'cordis'
import { createHarness } from '@new-harness/base'
import { composeHarness } from '@new-harness/base'
import type { Harness } from '@new-harness/base'
import type { LlmFallbackTarget, LlmProviderPolicy } from '@new-harness/llm'
import { BrowserService } from '@new-harness/browser'
import { LocalBrowserProvider } from '@new-harness/browser-local'
import { runOnce } from '@new-harness/headless'
import { createApprovalPolicy } from '@new-harness/approval-policy'
import type { ApprovalPolicy } from '@new-harness/approval-policy'
import { LocalAttachmentService } from '@new-harness/attachment-local'
import { resolveHarnessHome, sessionFile } from '@new-harness/home-paths'
import { loadPricing, samplesFromEvents, summarizeCost } from '@new-harness/llm-pricing'
import { measureContext } from '@new-harness/llm-token-meter'
import { forkSession, listSessions, readSessionEvents, readSessionMeta } from '@new-harness/session-persistence-jsonl'
import { searchSessions } from '@new-harness/session-query'
import type { SessionSearchResult } from '@new-harness/session-query'
import { readTaskJournal } from '@new-harness/tasks'
import { exportSession } from '@new-harness/session-export'
import { projectTurns } from '@new-harness/session-projection'
import { readTrace, renderTrace } from '@new-harness/session-trace'
import { renderReplay, verifySession } from '@new-harness/session-replay'
import { renderEvalReport, runFixtures } from '@new-harness/eval'
import { runStdioRpc } from '@new-harness/sdk-rpc'
import { createTavilySearch } from '@new-harness/search-tavily'
import { createSearxngSearch } from '@new-harness/search-searxng'
import { DEFAULT_PROFILE_NAME, dumpConfig, dumpConfigSchema, dumpProfile, installBundle, listProfileBundles, loadBundles, loadProfile, profileDataHome, profileOverrides, removeBundle, resolveComposeRows, syncProfile, watchProfile } from '@new-harness/profile'
import type { ResolvedProfile } from '@new-harness/profile'
import { SETTING_KEYS, loadSettings, saveSettings, unsetSetting } from '@new-harness/settings'
import { expandCommand, findCommand, loadCommands } from '@new-harness/command'
import type { Settings } from '@new-harness/settings'
import { harnessOptionsFromProfile } from './harness-options.ts'
import { readDefaultMode, runModes } from './modes.ts'
import { KNOWN_COMMANDS, parseArgs, shadowedProfileWarning } from './args.ts'
import { foldJobHistory, liveJobsOf, renderJobHistory, renderLiveJobs } from './jobs.ts'
import { pluginHostOf, renderPlugins } from './plugins.ts'
import type { PluginInfoLike } from './plugins.ts'
import { reloadProfileHarness } from './profile-reload.ts'
import { parsePlanCommand } from './plan.ts'
import { entryArg, entryBaseHome, entryPositional, launchProfile } from './entry.ts'
import type { EntryHosts } from './entry.ts'
import { openCliWriterLease } from './lease.ts'
import { runJson } from './run-json.ts'
import type { RunJsonEvent } from './run-json.ts'
import { runUp } from './up.ts'

/** `browser open` 打到终端的正文字符上限；provider 自己允许更长，终端不合适。 */
const BROWSER_TEXT_CHARS = 8000

/**
 * 把会话搜索结果显示成一行一条命中。
 * @param results - 搜索结果。
 * @param query - 查询文本（用于无命中提示）。
 */
function writeSessionSearch(results: readonly SessionSearchResult[], query: string): void {
  if (results.length === 0) {
    stdout.write(`no matches for "${query}"\n`)
    return
  }
  for (const result of results) {
    const time = result.updatedAt === undefined
      ? ''
      : `  ${new Date(result.updatedAt).toISOString().replace('T', ' ').slice(0, 19)}`
    if (result.error !== undefined) {
      stdout.write(`${result.sessionId}${time}  error=${result.error}\n`)
      continue
    }
    for (const match of result.matches) {
      stdout.write(`${result.title ?? result.sessionId}${time}  ${match.type}:${match.seq}  ${match.snippet}\n`)
    }
    if (result.skippedLines !== undefined) {
      stdout.write(`${result.sessionId}${time}  skipped ${result.skippedLines} malformed line(s)\n`)
    }
  }
}

/**
 * 把一段文本压成单行并截断。
 * @param text - 原始文本。
 * @param max - 最大字符数。
 * @returns 单行摘要。
 */
function oneLine(text: string, max = 240): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/**
 * 一行错误描述。
 * @param error - 捕获到的错误。
 * @returns 文本。
 */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 找最近更新的会话 id，作为只读命令的缺省目标。
 * @param home - profile 数据根（sessions/ 所在目录）。
 * @returns 最近一条会话 id；没有任何会话时为 undefined。
 */
async function latestSessionId(home: string): Promise<string | undefined> {
  return (await listSessions(home))[0]?.id
}

/** `providers` 子命令输出的一条 provider 报告；目录是最近一次发现的缓存。 */
interface ProviderReport {
  /** provider 身份。 */
  readonly id: string
  /** 给用户看的名称。 */
  readonly label?: string
  /** 设置界面里的配置键。 */
  readonly settingsKey?: string
  /** 默认 baseURL。 */
  readonly defaultBaseURL?: string
  /** 可提供 baseURL 的环境变量名。 */
  readonly baseURLEnv?: readonly string[]
  /** 可提供 API key 的环境变量名。 */
  readonly apiKeyEnv?: readonly string[]
  /** 发现缓存里的模型目录；没有成功刷新过时为空数组。 */
  readonly models: readonly { readonly id: string; readonly label?: string }[]
  /** 当前配置是否可用。 */
  readonly configured: boolean
  /** 配置失败原因；可用时省略。 */
  readonly error?: string
  /** 最近一次发现失败的原因；成功刷新或没有失败过时省略。 */
  readonly catalogError?: string
  /** 当前生效的失败策略；没有配置策略时省略。 */
  readonly policy?: LlmProviderPolicy
}

/**
 * 把一次目录刷新失败压成展示文本。
 *
 * 没有探测函数的 provider 只是不支持发现，不是目录失败，返回 undefined；
 * 其余错误（配置被拒、端点失败、结果结构非法）都按目录失败展示。
 * @param error - `refreshModels()` 抛出的错误。
 * @returns 可打印的失败原因；不支持发现时为 undefined。
 */
function catalogFailureOf(error: unknown): string | undefined {
  const record = error as { code?: unknown } | null
  if (record?.code === 'LLM_DISCOVERY_UNSUPPORTED') return undefined
  return describe(error)
}

/**
 * 把一条 fallback 目标压成展示文本。
 * @param target - 已生效的目标。
 * @returns `provider/model`，省略模型时用 `provider/*`。
 */
function formatFallbackTarget(target: LlmFallbackTarget): string {
  return `${target.provider}/${target.model ?? '*'}`
}

/**
 * 把 provider 的失败策略压成一行展示文本。
 * @param policy - 当前生效的策略。
 * @returns `retry=2 fallback=openai/gpt-4o limits=2/60` 形状的文本。
 */
function formatPolicy(policy: LlmProviderPolicy): string {
  const parts: string[] = []
  if (policy.retry !== undefined) parts.push(`retry=${policy.retry.attempts}`)
  if (policy.fallback !== undefined) {
    parts.push(`fallback=${policy.fallback.map(formatFallbackTarget).join(',')}`)
  }
  if (policy.limits !== undefined) {
    parts.push(`limits=${policy.limits.concurrency ?? '-'}/${policy.limits.requestsPerMinute ?? '-'}`)
  }
  return parts.join(' ')
}

/**
 * 把 profile 解析期的 warning 写到 stderr，保持 stdout 可机读。
 * @param warnings - profile warning。
 */
function writeProfileWarnings(warnings: readonly string[]): void {
  for (const warning of warnings) process.stderr.write(`profile: ${warning}\n`)
}

/**
 * 判断某个 profile 是否已经有自己的 `profile.json`。
 * @param baseHome - base home，`profiles/` 的容器。
 * @param name - profile 目录名。
 * @returns 文件存在且是普通文件时为 true。
 */
async function hasProfileFile(baseHome: string, name: string): Promise<boolean> {
  return await stat(join(baseHome, 'profiles', name, 'profile.json'))
    .then((info) => info.isFile())
    .catch(() => false)
}

/** `--dump-*` 只检查 profile，不启动任何入口。 */
const DUMP_FLAGS: readonly string[] = ['--dump-profile', '--dump-config', '--dump-config-schema']

/**
 * 真实入口实现：动态 import 各入口包，没被选中的入口不为 CLI 启动付费。
 *
 * Web 宿主一直运行到 SIGINT/SIGTERM，然后关闭；headless 跑完一轮打印结果；
 * sdk 只有在 TTY 里才开 REPL（非 TTY 直接退出，脚本应改用 headless）。
 *
 * @returns 交给 {@link launchProfile} 的 hosts。
 */
function createEntryHosts(): EntryHosts {
  return {
    web: async (ctx) => {
      const { startWebHost } = await import('@new-harness/web')
      const portText = entryArg(ctx.args, '--port')
      const port = portText === undefined ? undefined : Number(portText)
      if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
        throw new Error(`invalid --port ${portText}`)
      }
      const token = entryArg(ctx.args, '--token')
      const model = entryArg(ctx.args, '--model')
      const title = entryArg(ctx.args, '--title')
      // `--mode` 优先，其次 `modes use` 记下的缺省；都只是新会话的创建选择。
      const mode = entryArg(ctx.args, '--mode') ?? await readDefaultMode(ctx.dataHome)
      const host = await startWebHost({
        home: ctx.baseHome,
        cwd: ctx.cwd,
        profile: ctx.profileName,
        ...(port === undefined ? {} : { port }),
        ...(token === undefined ? {} : { token }),
        ...(model === undefined ? {} : { route: { provider: 'deepseek', model } }),
        ...(mode === undefined ? {} : { mode }),
        ...(title === undefined ? {} : { title }),
        ...(ctx.args.includes('--yes') ? { yes: true } : {}),
        ...(process.env.TAVILY_API_KEY !== undefined
          ? { search: createTavilySearch() }
          : process.env.SEARXNG_URL !== undefined
            ? { search: createSearxngSearch() }
            : {}),
      })
      stdout.write(`new-harness web  ${host.url}\nsession ${host.sessionId}\n`)
      // 没有信号时 HTTP 服务本身会保持进程存活；收到信号先关宿主再返回。
      await new Promise<void>((resolve) => {
        const stop = (): void => {
          process.off('SIGINT', stop)
          process.off('SIGTERM', stop)
          resolve()
        }
        process.once('SIGINT', stop)
        process.once('SIGTERM', stop)
      })
      await host.close()
    },
    headless: async (ctx) => {
      // `run` 分支已经静态加载 headless；入口仍按“各自付款”写动态 import。
      const { runOnce: runHeadless } = await import('@new-harness/headless')
      const prompt = entryPositional(ctx.args).join(' ').trim()
      if (prompt === '') {
        throw new Error('headless entry needs a prompt, e.g. new-harness <profile> "explain the build"')
      }
      const mode = entryArg(ctx.args, '--mode') ?? await readDefaultMode(ctx.dataHome)
      // headless 建 harness、跑一轮、dispose 都在包内完成：CLI 在调用边界登记一次
      // 写租约，覆盖整段 home 写；没有 hostd 的 home 返回 unregistered 并警告。
      const lease = await openCliWriterLease({ home: ctx.dataHome })
      lease.onPause = (text) => process.stderr.write(`[lease] ${text}\n`)
      try {
        const acquisition = await lease.acquire()
        if (acquisition === 'unregistered') {
          process.stderr.write(`[lease] no record daemon for ${ctx.dataHome}; writing without a writer lease\n`)
        }
        const result = await runHeadless(prompt, {
          home: ctx.dataHome,
          cwd: ctx.cwd,
          profile: ctx.profile,
          ...(mode === undefined ? {} : { mode }),
        })
        if (result.text.length > 0) stdout.write(result.text + '\n')
      } finally {
        await lease.close()
      }
    },
    sdk: async (ctx) => {
      // 非 TTY（管道、CI）没有交互可言：直接退出，脚本应改用 headless。
      if (stdin.isTTY !== true) return
      const { createClient } = await import('@new-harness/sdk')
      const client = await createClient({
        home: ctx.dataHome,
        cwd: ctx.cwd,
        profile: ctx.profile,
        onEvent: (event) => {
          if (event.type === 'delta') stdout.write(event.text)
          else if (event.type === 'done' && event.content.length > 0) stdout.write('\n')
        },
      })
      stdout.write(`new-harness sdk  session ${client.sessionId}\nType a message, /exit to quit.\n`)
      const rl = createInterface({ input: stdin, output: stdout, terminal: true })
      try {
        for (;;) {
          let line: string
          try {
            line = await rl.question('\n> ')
          } catch {
            break
          }
          const text = line.trim()
          if (text.length === 0) continue
          if (text === '/exit' || text === '/quit') break
          try {
            await client.run(text)
          } catch (error) {
            stdout.write(`\n[turn failed] ${describe(error)}\n`)
          }
        }
      } finally {
        rl.close()
        await client.close()
      }
    },
  }
}

/**
 * 运行 CLI。
 * @returns 进程退出时 resolve。
 */
async function main(): Promise<void> {
  let argv = process.argv.slice(2)
  const first = argv[0]
  // `new-harness <profile>`：首参既不是子命令、也不以 '-' 开头时，它是 profile 名；
  // 由 profile 的 `entry` 决定启动哪个入口（缺省 chat）。
  if (first !== undefined && !first.startsWith('-') && !KNOWN_COMMANDS.has(first)) {
    const rest = argv.slice(1)
    const routed = await loadProfile(entryBaseHome(argv), first)
    writeProfileWarnings(routed.warnings)
    if (DUMP_FLAGS.some((flag) => rest.includes(flag)) || routed.entry === 'chat') {
      // chat 与 dump 都走进现有参数流程：把 profile 名折回 `--profile`，不递归调用。
      argv = ['chat', ...rest, '--profile', first]
    } else {
      await launchProfile(routed, rest, createEntryHosts())
      return
    }
  }
  let parsed
  try {
    parsed = parseArgs(argv)
  } catch (error) {
    stdout.write(`new-harness: ${describe(error)}\n`)
    process.exitCode = 2
    return
  }
  if ('help' in parsed) {
    stdout.write(parsed.text)
    return
  }
  // `--home` 是 base home（`profiles/` 的容器）；运行时数据根按 profile 名映射：
  // default 仍是 base home，其它 profile 用 `<baseHome>/profiles/<name>`。
  // eval 的夹具自带录制、不读用户 home，所以它没有这个字段。
  const baseHome = ('home' in parsed ? parsed.home : undefined) ?? resolveHarnessHome()
  // 首参按子命令解析；若同一 home 下还有同名 profile，提示怎么进它，不静默吞掉。
  const shadowed = shadowedProfileWarning(
    first,
    first === undefined ? false : await hasProfileFile(baseHome, first),
  )
  if (shadowed !== undefined) process.stderr.write(`profile: ${shadowed}\n`)
  if (parsed.command === 'up') {
    // 一条命令起整套产品：supervisor（控制面没在跑时）+ web；地址就绪后打印。
    await runUp({
      home: baseHome,
      port: parsed.port,
      browser: parsed.browser,
      ...(parsed.model === undefined ? {} : { model: parsed.model }),
      ...(parsed.controlPort === undefined ? {} : { controlPort: parsed.controlPort }),
      ...(parsed.hostdPort === undefined ? {} : { hostdPort: parsed.hostdPort }),
    })
    return
  }
  const profileName = ('profile' in parsed ? parsed.profile : undefined) ?? DEFAULT_PROFILE_NAME
  const dataHome = profileDataHome(baseHome, profileName)
  if (
    (parsed.command === 'chat' || parsed.command === 'run')
    && (parsed.dumpProfile || parsed.dumpConfig || parsed.dumpConfigSchema)
  ) {
    const profile = await loadProfile(baseHome, profileName)
    writeProfileWarnings(profile.warnings)
    if (parsed.dumpProfile) {
      stdout.write(dumpProfile(profile) + '\n')
      return
    }
    // 后两种 dump 看的是“装入 bundle 之后”的行：组合结果与组合行的词汇表都
    // 只有加载过 bundle 才存在。加载失败的错误直接上抛，退出码 1。
    const bundles = profile.dir === undefined
      ? await loadBundles(profile.bundles)
      : await loadBundles(profile.bundles, { baseDir: profile.dir })
    const compose = resolveComposeRows(bundles, profileOverrides(bundles, profile))
    writeProfileWarnings(compose.warnings)
    if (parsed.dumpConfig) {
      stdout.write(dumpConfig(profile, compose) + '\n')
      return
    }
    // schema 的 compose 词汇表必须包含“还没被 compose 删掉的行”：否则一份
    // `{ "id": "x", "disabled": true }` 会让自己变成非法清单。所以这里传加载后、
    // 打补丁前的两批行（带各自的 configSchema），而不是 compose 的结果。
    const schemaRows = bundles.flatMap((bundle) => [
      ...bundle.rows,
      ...(bundle.sessionRows ?? []),
    ])
    stdout.write(dumpConfigSchema(schemaRows) + '\n')
    return
  }
  if (parsed.command === 'modes') {
    // `modes` 只读模式文件与内置模式；`use` 只写缺省模式文件，不打开会话。
    process.exitCode = await runModes(parsed, dataHome, (text) => stdout.write(text))
    return
  }
  if (parsed.command === 'profile') {
    try {
      if (parsed.action === 'install') {
        const installed = await installBundle({
          home: baseHome,
          profile: parsed.profile,
          spec: parsed.spec,
          packageManager: parsed.packageManager,
        })
        const version = installed.version === undefined ? '' : `@${installed.version}`
        stdout.write(`installed ${installed.name}${version} in profile "${parsed.profile}"\n`)
        stdout.write(`  engines.newHarness: ${installed.engines ?? '(not declared)'}\n`)
      } else if (parsed.action === 'remove') {
        const removed = await removeBundle({
          home: baseHome,
          profile: parsed.profile,
          name: parsed.name,
          packageManager: parsed.packageManager,
        })
        stdout.write(removed
          ? `removed ${parsed.name} from profile "${parsed.profile}"\n`
          : `bundle "${parsed.name}" is not in profile "${parsed.profile}"\n`)
      } else if (parsed.action === 'sync') {
        const synced = await syncProfile(baseHome, parsed.profile, { packageManager: parsed.packageManager })
        stdout.write(`synced profile "${parsed.profile}" (${parsed.packageManager})\n`)
        if (synced.installed.length === 0) {
          stdout.write('  (no bundles resolved)\n')
        } else {
          for (const bundle of synced.installed) stdout.write(`  ${bundle}\n`)
        }
        // bundle 起不来只提示，不把 sync 判成失败：默认 bundle 由宿主提供，
        // “从 profile 目录解析不到”不一定意味着整套 harness 不可用。
        writeProfileWarnings(synced.warnings)
      } else {
        for (const bundle of await listProfileBundles(baseHome, parsed.profile)) stdout.write(`${bundle}\n`)
      }
    } catch (error) {
      process.stderr.write(`new-harness: ${describe(error)}\n`)
      process.exitCode = 1
    }
    return
  }
  if (parsed.command === 'attachments') {
    // 只清理存储，不打开会话、不启动 harness：先挂一个只做存储的 provider，
    // gc() 扫描 <home>/attachments 与 <home>/sessions 后按引用删文件。
    const ctx = new Context()
    const service = new LocalAttachmentService(ctx, { home: dataHome })
    try {
      const result = await service.gc()
      stdout.write(`removed ${result.removed} attachment(s), ${result.bytes} bytes\n`)
    } finally {
      await ctx.fiber.dispose()
    }
    return
  }
  if (parsed.command === 'fork') {
    const forked = await forkSession(dataHome, parsed.sessionId, {
      ...(parsed.seq === undefined ? {} : { atSeq: parsed.seq }),
    })
    stdout.write(`forked ${parsed.sessionId} -> ${forked}\n`)
    return
  }
  if (parsed.command === 'turns') {
    const turns = projectTurns(await readSessionEvents(dataHome, parsed.sessionId))
    if (turns.length === 0) {
      stdout.write('(no turns)\n')
    } else {
      for (const turn of turns) {
        const state = turn.outcome ?? 'open'
        const steps = turn.steps === undefined ? 'steps=?' : `steps=${turn.steps}`
        const tools = turn.toolCalls === undefined ? 'tools=?' : `tools=${turn.toolCalls}`
        const attempts = turn.attempts === undefined ? 'attempts=?' : `attempts=${turn.attempts}`
        const tokens = turn.inputTokens === undefined || turn.outputTokens === undefined
          ? 'tokens=?'
          : `tokens=${turn.inputTokens}/${turn.outputTokens}`
        stdout.write(`#${turn.turn} ${state} ${steps} ${tools} ${attempts} ${tokens}\n  input: ${oneLine(turn.input)}\n`)
        if (turn.reply !== undefined) stdout.write(`  reply: ${oneLine(turn.reply)}\n`)
      }
    }
    return
  }
  if (parsed.command === 'usage') {
    // 只读会话日志：--session 缺省取最近一条；pricing.json 与 llm.json 一样
    // 落在 profile 数据根，而不是 base home。
    const sessionId = parsed.sessionId ?? await latestSessionId(dataHome)
    if (sessionId === undefined) {
      stdout.write(`no sessions in ${dataHome}\n`)
      return
    }
    const events = await readSessionEvents(dataHome, sessionId)
    const context = measureContext(events).latest
    const samples = samplesFromEvents(events)
    const summary = summarizeCost(samples, loadPricing(dataHome))
    let inputTokens = 0
    let outputTokens = 0
    for (const sample of samples) {
      inputTokens += sample.usage.inputTokens
      outputTokens += sample.usage.outputTokens
    }
    const meta = await readSessionMeta(dataHome, sessionId)
    const budget = meta.budget
    const usedTotal = inputTokens + outputTokens
    const remaining = budget === undefined ? undefined : Math.max(0, budget.maxTotalTokens - usedTotal)
    if (parsed.json) {
      stdout.write(JSON.stringify({
        session: sessionId,
        calls: samples.length,
        inputTokens,
        outputTokens,
        usage: { inputTokens, outputTokens, totalTokens: usedTotal },
        ...(budget === undefined ? {} : { budget, remaining }),
        currency: summary.currency,
        models: summary.models,
        total: summary.total,
        unknownModels: summary.unknownModels,
        unknownCalls: summary.unknownCalls,
        ...(context === undefined ? {} : { context }),
      }, null, 2) + '\n')
      return
    }
    stdout.write(`usage  ${sessionId}  calls=${samples.length}  input=${inputTokens}  output=${outputTokens}\n`)
    if (context === undefined) {
      stdout.write('context  unknown\n')
    } else {
      const sides = [`total=${context.estimate.total}`]
      if (context.contextWindow !== undefined) sides.push(`window=${context.contextWindow}`)
      if (context.ratio !== undefined) sides.push(`ratio=${context.ratio.toFixed(4)}`)
      if (context.remaining !== undefined) sides.push(`remaining=${context.remaining}`)
      if (context.partial) sides.push('partial')
      stdout.write(`context  ${sides.join('  ')}\n`)
    }
    if (budget === undefined) {
      stdout.write('budget  none\n')
    } else {
      const sides = [
        `total=${budget.maxTotalTokens}`,
        ...(budget.maxInputTokens === undefined ? [] : [`input=${budget.maxInputTokens}`]),
        ...(budget.maxOutputTokens === undefined ? [] : [`output=${budget.maxOutputTokens}`]),
      ]
      stdout.write(`budget  ${sides.join(' ')}  used-input=${inputTokens}  used-output=${outputTokens}  used-total=${usedTotal}  remaining=${remaining}\n`)
    }
    if (samples.length === 0) {
      stdout.write('no usage recorded in this session\n')
      return
    }
    if (summary.models.length === 0) {
      const file = join(dataHome, 'pricing.json')
      stdout.write(existsSync(file)
        ? `cost: unknown (${file} has no price for the recorded models)\n`
        : `cost: unknown (no ${file})\n`)
    } else {
      for (const model of summary.models) {
        stdout.write(`  ${model.model}  calls=${model.calls}  input=${model.inputTokens}  output=${model.outputTokens}  cost=${model.total}\n`)
      }
      stdout.write(`cost  ${summary.total} ${summary.currency}\n`)
    }
    if (summary.unknownCalls > 0) {
      const models = summary.unknownModels.map((model) => `${model.model} x${model.calls}`).join(', ')
      stdout.write(`unknown  ${models}  calls=${summary.unknownCalls}\n`)
    }
    return
  }
  if (parsed.command === 'trace') {
    const sessionId = parsed.sessionId ?? await latestSessionId(dataHome)
    if (sessionId === undefined) {
      stdout.write(`no sessions in ${dataHome}\n`)
      return
    }
    const turns = await readTrace(dataHome, sessionId)
    if (parsed.json) {
      stdout.write(JSON.stringify(turns, null, 2) + '\n')
    } else if (turns.length === 0) {
      stdout.write('(no turns)\n')
    } else {
      stdout.write(renderTrace(turns) + '\n')
    }
    return
  }
  if (parsed.command === 'replay') {
    // 只读会话日志：按 request/header + request/snapshot 重建每步请求并校验，
    // 不重发模型请求。任何一条 check 失败都以退出码 1 收场，`--json` 输出完整报告。
    const sessionId = parsed.sessionId ?? await latestSessionId(dataHome)
    if (sessionId === undefined) {
      stdout.write(`no sessions in ${dataHome}\n`)
      return
    }
    const report = await verifySession(dataHome, sessionId)
    if (parsed.json) {
      stdout.write(JSON.stringify(report, null, 2) + '\n')
    } else {
      stdout.write(renderReplay(report) + '\n')
    }
    if (!report.ok) process.exitCode = 1
    return
  }
  if (parsed.command === 'eval') {
    // 夹具自带录制：执行只读夹具目录，在临时 home/cwd 上组最小 harness，
    // 不打开用户会话、不挂真实工具。任一用例失败都以退出码 1 收场。
    let report
    try {
      report = await runFixtures(parsed.dir)
    } catch (error) {
      stdout.write(`new-harness: ${describe(error)}\n`)
      process.exitCode = 1
      return
    }
    stdout.write(parsed.json ? JSON.stringify(report, null, 2) + '\n' : renderEvalReport(report) + '\n')
    if (!report.ok) process.exitCode = 1
    return
  }
  if (parsed.command === 'browser') {
    // 只挂 seam + 本地 provider：不开会话、不加载 profile，浏览器命令与聊天
    // 完全解耦。找不到 Edge/Chrome 时 printError + 退出码 1，不挂起等待。
    const ctx = new Context()
    await ctx.use(BrowserService)
    ctx.browser.registerProvider(new LocalBrowserProvider({}))
    try {
      if (parsed.action === 'open') {
        const page = await ctx.browser.fetchPage(parsed.url)
        if (parsed.json) {
          stdout.write(JSON.stringify(page, null, 2) + '\n')
          return
        }
        const shown = page.text.length > BROWSER_TEXT_CHARS
          ? `${page.text.slice(0, BROWSER_TEXT_CHARS)}\n[truncated]`
          : page.text
        stdout.write(`${page.title ?? '(no title)'}\n${page.finalUrl}\n\n${shown}\n`)
      } else {
        const shot = await ctx.browser.screenshot(
          parsed.url,
          parsed.out === undefined ? {} : { path: parsed.out },
        )
        if (parsed.json) {
          stdout.write(JSON.stringify(shot, null, 2) + '\n')
          return
        }
        const size = shot.width === undefined || shot.height === undefined ? '' : ` (${shot.width}x${shot.height})`
        stdout.write(`screenshot saved to ${shot.path}${size}\n`)
      }
    } catch (error) {
      process.stderr.write(`new-harness browser: ${describe(error)}\n`)
      process.exitCode = 1
    } finally {
      await ctx.fiber.dispose()
    }
    return
  }
  if (parsed.command === 'export') {
    const exported = await exportSession(dataHome, parsed.sessionId)
    if (parsed.out === undefined) {
      stdout.write(exported.markdown + '\n')
    } else {
      await writeFile(parsed.out, exported.markdown + '\n', 'utf8')
      stdout.write(`exported ${exported.sessionId} to ${parsed.out}\n`)
    }
    return
  }
  if (parsed.command === 'search') {
    const results = await searchSessions(dataHome, parsed.query, {
      regex: parsed.regex,
      ...(parsed.limit === undefined ? {} : { limit: parsed.limit }),
    })
    writeSessionSearch(results, parsed.query)
    return
  }
  if (parsed.command === 'sessions') {
    if (parsed.action === 'search') {
      const results = await searchSessions(dataHome, parsed.query ?? '', {
        regex: parsed.regex,
        ...(parsed.limit === undefined ? {} : { limit: parsed.limit }),
      })
      if (parsed.json) stdout.write(JSON.stringify({ query: parsed.query, results }, null, 2) + '\n')
      else writeSessionSearch(results, parsed.query ?? '')
      return
    }
    const sessions = await listSessions(dataHome)
    if (sessions.length === 0) {
      stdout.write(`no sessions in ${dataHome}\n`)
      return
    }
    for (const session of sessions) {
      const time = new Date(session.updatedAt).toISOString().replace('T', ' ').slice(0, 19)
      const parent = session.parent === undefined ? '' : `  parent=${session.parent}`
      // 模式 id 从会话头读：会话列表行本身不带模式（fork/resume 都以头部为准）。
      const meta = await readSessionMeta(dataHome, session.id).catch(() => undefined)
      const mode = meta?.mode === undefined ? '' : `  [${meta.mode}]`
      stdout.write(`${time}  ${session.id}  ${session.title ?? session.preview ?? '(no preview)'}${mode}${parent}\n`)
    }
    return
  }

  if (parsed.command === 'jobs') {
    const sessionId = parsed.sessionId ?? (await listSessions(dataHome))[0]?.id
    if (sessionId === undefined) {
      stdout.write(`no sessions in ${dataHome}\n`)
      return
    }
    const rows = foldJobHistory(await readSessionEvents(dataHome, sessionId))
    if (parsed.json) {
      stdout.write(JSON.stringify({ session: sessionId, jobs: rows }, null, 2) + '\n')
      return
    }
    stdout.write(`session ${sessionId}\n`)
    stdout.write(renderJobHistory(rows))
    if (parsed.action !== 'list') {
      // 独立进程没有活体注册表：输出环与停止只存在于 chat REPL / Web 宿主进程。
      stdout.write(
        'jobs output/kill need the live process that owns the job; run them in chat (/job <id>, /job kill <id>) or use the Web tasks page\n',
      )
      process.exitCode = 1
    }
    return
  }

  if (parsed.command === 'plugins') {
    const resolved = await loadProfile(baseHome, profileName)
    const ctx = new Context()
    try {
      // 只组装行、不打开会话：插件管理不需要会话，也不应留下空会话。
      await composeHarness(ctx, { profile: resolved, home: dataHome, cwd: process.cwd() })
      const host = pluginHostOf(ctx)
      if (host === undefined) {
        throw new Error('pluginHost is not mounted (the plugins row is disabled or missing)')
      }
      const printPlugin = (info: PluginInfoLike): void => {
        if (parsed.json) stdout.write(JSON.stringify(info, null, 2) + '\n')
        else stdout.write(renderPlugins([info]))
      }
      if (parsed.action === 'list') {
        const plugins = host.list()
        if (parsed.json) stdout.write(JSON.stringify({ plugins }, null, 2) + '\n')
        else stdout.write(renderPlugins(plugins))
      } else if (parsed.target === undefined) {
        throw new Error(`plugins ${parsed.action} needs a target`)
      } else if (parsed.action === 'install') {
        printPlugin(await host.install(parsed.target))
      } else if (parsed.action === 'add') {
        printPlugin((await host.installFromRegistry(parsed.target)).plugin)
      } else if (parsed.action === 'remove') {
        const removed = await host.remove(parsed.target)
        if (parsed.json) stdout.write(JSON.stringify({ name: parsed.target, removed }, null, 2) + '\n')
        else stdout.write(removed ? `removed ${parsed.target}\n` : `plugin "${parsed.target}" is not an installed package\n`)
        if (!removed) process.exitCode = 1
      } else if (parsed.action === 'enable') {
        printPlugin(await host.enable(parsed.target))
      } else if (parsed.action === 'disable') {
        await host.disable(parsed.target)
        if (parsed.json) stdout.write(JSON.stringify({ name: parsed.target, status: 'disabled' }, null, 2) + '\n')
        else stdout.write(`disabled ${parsed.target}\n`)
      } else {
        printPlugin(await host.reload(parsed.target))
      }
    } catch (error) {
      stdout.write(`plugins: ${describe(error)}\n`)
      process.exitCode = 1
    } finally {
      await ctx.fiber.dispose()
    }
    return
  }

  if (parsed.command === 'tasks') {
    // 只读检查：独立进程没有活体 jobs 注册表，start/retry/cancel 只走工具/API。
    const snapshot = await readTaskJournal(dataHome)
    const visible = parsed.sessionId === undefined
      ? [...snapshot.tasks]
      : snapshot.tasks.filter((task) => task.owner === parsed.sessionId || task.owner === undefined)
    visible.sort((left, right) => right.updatedAt - left.updatedAt)
    if (parsed.id !== undefined) {
      const task = visible.find((entry) => entry.id === parsed.id)
      if (task === undefined) {
        stdout.write(`no task "${parsed.id}" in ${snapshot.file}\n`)
        process.exitCode = 1
        return
      }
      if (parsed.json) {
        stdout.write(JSON.stringify(task, null, 2) + '\n')
        return
      }
      stdout.write(`task ${task.id}\n`)
      stdout.write(`  status       ${task.status}\n`)
      stdout.write(`  kind         ${task.kind}\n`)
      stdout.write(`  attempts     ${task.attempts}\n`)
      if (task.owner !== undefined) stdout.write(`  owner        ${task.owner}\n`)
      stdout.write(`  created      ${new Date(task.createdAt).toISOString()}\n`)
      stdout.write(`  updated      ${new Date(task.updatedAt).toISOString()}\n`)
      stdout.write(`  title        ${task.title}\n`)
      stdout.write(`  instruction  ${task.instruction}\n`)
      if (task.jobId !== undefined) stdout.write(`  job          ${task.jobId}\n`)
      if (task.result !== undefined) stdout.write(`  result       ${task.result}\n`)
      if (task.error !== undefined) stdout.write(`  error        ${task.error}\n`)
      if (task.history.length > 0) {
        stdout.write('  attempts:\n')
        for (const attempt of task.history) {
          const span = [
            `started=${attempt.startedAt === undefined ? '-' : new Date(attempt.startedAt).toISOString()}`,
            `ended=${attempt.endedAt === undefined ? '-' : new Date(attempt.endedAt).toISOString()}`,
          ].join('  ')
          stdout.write(`    #${attempt.attempt}  ${attempt.status}  job=${attempt.jobId ?? '-'}  ${span}\n`)
          if (attempt.result !== undefined) stdout.write(`        result: ${attempt.result}\n`)
          if (attempt.error !== undefined) stdout.write(`        error: ${attempt.error}\n`)
        }
      }
      return
    }
    if (parsed.json) {
      stdout.write(JSON.stringify(visible, null, 2) + '\n')
      return
    }
    if (visible.length === 0) {
      stdout.write(`no tasks in ${snapshot.file}\n`)
      return
    }
    stdout.write(`tasks  ${snapshot.file}  count=${visible.length}\n`)
    for (const task of visible) {
      stdout.write(`${task.id}  ${task.status}  kind=${task.kind}  attempts=${task.attempts}  updated=${new Date(task.updatedAt).toISOString()}  ${task.title}\n`)
    }
    return
  }
  if (parsed.command === 'settings') {
    if (parsed.action === 'show') {
      stdout.write(JSON.stringify(await loadSettings(dataHome), null, 2) + '\n')
      return
    }
    const key = parsed.key
    if (key === undefined || !(SETTING_KEYS as readonly string[]).includes(key)) {
      stdout.write(`new-harness: unknown setting "${key ?? ''}"; expected ${SETTING_KEYS.join(', ')}\n`)
      process.exitCode = 2
      return
    }
    if (parsed.action === 'set') {
      const value = parsed.value
      if (value === undefined) {
        stdout.write('new-harness: settings set needs a value\n')
        process.exitCode = 2
        return
      }
      const next = await saveSettings(dataHome, { [key]: value })
      stdout.write(JSON.stringify(next, null, 2) + '\n')
    } else {
      const next = await unsetSetting(dataHome, key as keyof Settings)
      stdout.write(JSON.stringify(next, null, 2) + '\n')
    }
    return
  }

  if (parsed.command === 'providers') {
    // 与 chat 相同的目录约定：`llm.json` 在 profile 数据根里，所以先解析 profile，
    // 再按它的行把能力选项带进组装，诊断到的 provider 目录才和真正聊天时一致。
    const resolvedProfile = await loadProfile(baseHome, profileName)
    writeProfileWarnings(resolvedProfile.warnings)
    // 组装与聊天走同一条路：createHarness 自己按 profile 行补能力开关与 route。
    const harness = await createHarness({ profile: resolvedProfile, home: dataHome })
    try {
      const llm = harness.ctx.llm
      // 带 --refresh 时逐个向端点发现；一个 provider 失败不能拖住其余 provider。
      const failures = new Map<string, string>()
      if (parsed.refresh) {
        for (const provider of llm.listProviders()) {
          try {
            await llm.refreshModels(provider.id)
          } catch (error) {
            const failure = catalogFailureOf(error)
            if (failure !== undefined) failures.set(provider.id, failure)
          }
        }
      }
      const providers: ProviderReport[] = llm.listProviders().map((provider) => ({
        ...provider,
        ...(provider.catalogError === undefined && failures.has(provider.id)
          ? { catalogError: failures.get(provider.id)! }
          : {}),
      }))
      if (parsed.json) {
        stdout.write(JSON.stringify({
          profile: profileName,
          providers,
          warnings: harness.llmWarnings,
        }, null, 2) + '\n')
      } else {
        stdout.write(`llm providers (profile: ${profileName}, home: ${dataHome})\n`)
        for (const provider of providers) {
          const bits = [`- ${provider.id}`]
          if (provider.label !== undefined) bits.push(provider.label)
          bits.push(`configured=${provider.configured}`)
          if (provider.settingsKey !== undefined) bits.push(`settings=${provider.settingsKey}`)
          if (provider.defaultBaseURL !== undefined) bits.push(`defaultBaseURL=${provider.defaultBaseURL}`)
          const models = provider.models.length === 0
            ? '(none)'
            : provider.models.map((model) => model.id).join(', ')
          bits.push(`models: ${models}`)
          stdout.write(bits.join('  ') + '\n')
          if (provider.policy !== undefined) {
            stdout.write(`  policy: ${formatPolicy(provider.policy)}\n`)
          }
          if (provider.error !== undefined) stdout.write(`  error: ${provider.error}\n`)
          if (provider.catalogError !== undefined) {
            stdout.write(`  catalog error: ${provider.catalogError}\n`)
          }
        }
        stdout.write(`warnings (${harness.llmWarnings.length}):\n`)
        if (harness.llmWarnings.length === 0) stdout.write('  (none)\n')
        else for (const warning of harness.llmWarnings) stdout.write(`  - ${warning}\n`)
      }
    } finally {
      const { sessionId } = harness
      await harness.dispose()
      // providers 是只读诊断：createHarness 新建的空会话不能留在会话列表里。
      await rm(sessionFile(dataHome, sessionId), { force: true }).catch(() => {})
    }
    return
  }

  const settings = await loadSettings(dataHome)
  const commands = await loadCommands(dataHome)
  const profile = await loadProfile(baseHome, profileName)
  writeProfileWarnings(profile.warnings)
  if (parsed.command === 'rpc') {
    // stdio 协议：stdout 只写 JSON-RPC，所以诊断（profile warning、组装失败）全走
    // stderr；`runStdioRpc()` 在 shutdown/EOF/信号后释放 harness 才返回。
    try {
      await runStdioRpc({
        harnessOptions: {
          ...harnessOptionsFromProfile({
            resume: parsed.resume,
            readOnlyTools: false,
            telemetry: false,
            ...(parsed.cwd === undefined ? {} : { cwd: parsed.cwd }),
            ...(parsed.sessionId === undefined ? {} : { sessionId: parsed.sessionId }),
          }, dataHome, settings, profile),
          // 与 chat/run 一致：有搜索后端时挂上 web_search。
          ...(process.env.TAVILY_API_KEY !== undefined
            ? { search: createTavilySearch() }
            : process.env.SEARXNG_URL !== undefined
              ? { search: createSearxngSearch() }
              : {}),
          // 没有交互 UI：缺省拒绝，`--yes` 才放行。
          approve: async () => parsed.yes,
        },
      })
    } catch (error) {
      process.stderr.write(`new-harness rpc: ${describe(error)}\n`)
      process.exitCode = 1
    }
    return
  }
  // `modes use` 记下的缺省模式：显式 `--mode` 永远优先，其次是这个文件，最后是
  // core 的缺省（内置 react）。缺省模式只影响新会话的创建选择。
  const defaultMode = parsed.mode ?? await readDefaultMode(dataHome)
  /** 把缺省模式补进 chat/run 的 flag 集合；显式 flag 已经赢过它。 */
  const withDefaultMode = <T extends { readonly mode?: string }>(value: T): T =>
    defaultMode === undefined || value.mode !== undefined ? value : { ...value, mode: defaultMode }
  const baseOptions = harnessOptionsFromProfile(withDefaultMode(parsed), dataHome, settings, profile)
  // home 写租约：chat / run 每次写 home（建 harness、每轮、dispose）前在 hostd 登记，
  // 写完释放；没有 hostd 的 home 返回 unregistered，CLI 照旧可写并打一行警告。
  const lease = await openCliWriterLease({ home: dataHome })
  lease.onPause = (text) => process.stderr.write(`[lease] ${text}\n`)
  let leaseWarned = false
  /**
   * 在写租约里执行一次 home 写：register → 写 → release。
   * @param task - 真正的写动作。
   * @param recordId - 正在写的会话 id（已知时）。
   * @returns 写动作结果。
   */
  const withWrite = async <T>(task: () => Promise<T>, recordId?: string): Promise<T> => {
    const acquisition = await lease.acquire(recordId)
    if (acquisition === 'unregistered' && !leaseWarned) {
      leaseWarned = true
      process.stderr.write(`[lease] no record daemon for ${dataHome}; writing without a writer lease\n`)
    }
    try {
      return await task()
    } finally {
      await lease.release()
    }
  }
  if (parsed.command === 'run') {
    const runOptions = {
      ...baseOptions,
      approve: async () => parsed.yes,
      ...(process.env.TAVILY_API_KEY !== undefined
        ? { search: createTavilySearch() }
        : process.env.SEARXNG_URL !== undefined
          ? { search: createSearxngSearch() }
          : {}),
    }
    if (parsed.json) {
      // 逐行 JSON：事件形状只在这里定，run 仍是一条 prompt 跑完就退出。
      // stdout 只写事件行，诊断（profile/租约 warning）都在 stderr。
      const writeEvent = (event: RunJsonEvent): void => {
        stdout.write(`${JSON.stringify(event)}\n`)
      }
      let exitCode = 1
      try {
        exitCode = (await withWrite(async () => await runJson(parsed.prompt, runOptions, writeEvent))).exitCode
      } catch (error) {
        // 轮次之外的失败（租约、组装）也要以事件收尾，不让 stdout 出现非 JSON 行。
        writeEvent({ type: 'error', message: describe(error) })
        writeEvent({ type: 'done', ok: false, exitCode: 1, text: '' })
      } finally {
        await lease.close()
      }
      process.exitCode = exitCode
      return
    }
    const result = await withWrite(async () => await runOnce(parsed.prompt, runOptions))
    await lease.close()
    if (result.text.length > 0) stdout.write(result.text + '\n')
    return
  }
  let policy: ApprovalPolicy
  try {
    policy = createApprovalPolicy({
      allow: parsed.allow.map((pattern) => new RegExp(pattern)),
      deny: parsed.deny.map((pattern) => new RegExp(pattern)),
      fallback: parsed.yes ? 'allow' : 'ask',
    })
  } catch (error) {
    stdout.write(`new-harness: invalid approval pattern: ${describe(error)}\n`)
    process.exitCode = 2
    return
  }
  const chatArgs = parsed
  let rl: ReturnType<typeof createInterface> | undefined
  /**
   * 顺序读取 REPL 输入。
   *
   * `rl.question` 在管道输入下会丢掉「没有 pending question 时」到达的行：脚本
   * 一次性写入 `/plan`、消息与 `y` 时会只剩第一行。这里自己排队 line 事件，
   * 由 REPL 与审批/评审共用，脚本化输入因此按顺序全部被消费。
   */
  const queuedLines: string[] = []
  const lineWaiters: Array<(line: string | undefined) => void> = []
  let linesClosed = false
  /**
   * 取下一行输入。
   * @returns 一行文本；输入结束（EOF）时为 undefined。
   */
  const readLine = (): Promise<string | undefined> => {
    const queued = queuedLines.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    if (linesClosed) return Promise.resolve(undefined)
    return new Promise<string | undefined>((resolve) => lineWaiters.push(resolve))
  }
  /**
   * 打印提示并读一行。
   * @param prompt - 要打印的提示文本。
   * @returns 一行文本；输入结束（EOF）时为 undefined。
   */
  const askLine = async (prompt: string): Promise<string | undefined> => {
    stdout.write(prompt)
    return await readLine()
  }
  /**
   * 用一份 profile 造 chat harness；初始启动与热重载共用同一条路径。
   * @param resolved - 要生效的 profile。
   * @param sessionId - 要沿用的会话 id；缺省由 flag/resume 决定。
   * @returns 造好的 harness。
   */
  const createChatHarness = async (resolved: ResolvedProfile, sessionId?: string): Promise<Harness> =>
    await withWrite(async () => await createHarness({
      ...harnessOptionsFromProfile(withDefaultMode(chatArgs), dataHome, settings, resolved),
      ...(process.env.TAVILY_API_KEY === undefined ? {} : { search: createTavilySearch() }),
      ...(sessionId === undefined ? {} : { sessionId }),
      ask: async (request) => {
        if (rl === undefined) throw new Error('no interactive input for ask_user')
        const choices = request.options === undefined || request.options.length === 0
          ? ''
          : '\n' + request.options.map((option, index) => `${index + 1}. ${option}`).join('\n')
        const answer = await askLine(`\n? ${request.question}${choices}\n> `)
        if (answer === undefined) throw new Error('no interactive input for ask_user')
        return answer
      },
      approve: async (request) => {
        const decision = policy.decide(request.command)
        if (decision === 'allow') return true
        if (decision === 'deny') return false
        if (rl === undefined) return false
        const answer = await askLine(`\nrun command? ${request.command} [y/N] `)
        return /^y(es)?$/i.test((answer ?? '').trim())
      },
      // 计划评审走同一条终端交互：先打印计划原文，再问批准；拒绝时允许一行
      // 反馈。输入结束（EOF）时抛错，`exit_plan` 失败关闭，计划保持激活。
      reviewPlan: async (request) => {
        stdout.write(`\n[plan review]\n${request.plan}\n`)
        if (rl === undefined) throw new Error('no interactive input for plan review')
        const answer = await askLine('approve plan? [y/N] ')
        if (answer === undefined) throw new Error('no interactive input for plan review')
        if (/^y(es)?$/i.test(answer.trim())) return { approved: true }
        const feedback = (await askLine('feedback (Enter to skip): ')) ?? ''
        const trimmed = feedback.trim()
        return { approved: false, ...(trimmed === '' ? {} : { feedback: trimmed }) }
      },
    }), sessionId)

  let running = false
  let closing = false
  let turnDelta = false
  /**
   * 打印 harness 级组装提示：插件失败与 compose warning。
   * @param target - 当前 harness。
   */
  const reportHarness = (target: Harness): void => {
    for (const plugin of target.plugins) {
      if (plugin.error !== undefined) stdout.write(`[plugin] ${plugin.name}: ${plugin.error}\n`)
    }
    writeProfileWarnings(target.composeWarnings)
  }
  /**
   * 把 REPL 的输出事件挂到当前 harness 上；换了 harness 必须重挂。
   * @param target - 当前 harness。
   */
  const bindHarnessEvents = (target: Harness): void => {
    target.ctx.on('record/append', (record, event) => {
      if (record.id !== target.record.id) return
      if (event.type === 'assistant/message') {
        const data = event.data as { content: string; toolCalls?: readonly { name: string }[] }
        if (!turnDelta && data.content.trim().length > 0) stdout.write(`\n${data.content}\n`)
        for (const call of data.toolCalls ?? []) stdout.write(`[tool] ${call.name}\n`)
      } else if (event.type === 'tool/result') {
        const data = event.data as { content: string; isError?: boolean }
        const short = data.content.split('\n').length <= 12 ? data.content.trimEnd() : oneLine(data.content)
        stdout.write(`[${data.isError === true ? 'tool error' : 'tool result'}] ${short}\n`)
      }
    })
    target.ctx.on('loop/delta', (_agent, text) => {
      turnDelta = true
      stdout.write(text)
    })
    target.ctx.on('agent/error', (_agent, error) => {
      stdout.write(`\n[error] ${describe(error)}\n`)
    })
  }

  let harness = await createChatHarness(profile)

  /**
   * 等所有进行中的轮结束，包括排队 pump 启动的后续轮。
   *
   * `whenIdle()` 在每轮边界都会 resolve；排队 pump 用 setTimeout(0) 才发下一条，
   * 所以每个边界后等一个短 tick，再确认 phase 与队列都空了才真正结束。
   * @returns 全部轮结算后 resolve。
   */
  const settleTurns = async (): Promise<void> => {
    for (;;) {
      try {
        await harness.agent.whenIdle()
      } catch (error) {
        stdout.write(`\n[turn failed] ${describe(error)}\n`)
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
      if (harness.agent.agent.phase === 'idle' && harness.queuedMessages().length === 0) return
    }
  }

  /**
   * 启动一轮；不阻塞输入循环，这样运行中还能读 `/queue` 与 `/steer`。
   * @param content - 用户消息。
   */
  const startTurn = (content: string): void => {
    running = true
    turnDelta = false
    void (async () => {
      try {
        // 一轮里的 record 追加都落在 home：整轮（含排队 pump 的后续轮）持有租约；
        // 冻结期间先显示暂停写、等解冻再登记，消息不丢。
        await withWrite(async () => {
          harness.agent.send({ content })
          await settleTurns()
        }, harness.sessionId)
      } catch (error) {
        stdout.write(`\n[turn failed] ${describe(error)}\n`)
      } finally {
        running = false
        if (turnDelta) stdout.write('\n')
        turnDelta = false
      }
    })()
  }
  reportHarness(harness)
  bindHarnessEvents(harness)
  // 只有真的存在 profile.json 才监听，与 Web 的存在性判断一致。事件只置标记，
  // 真正的重建发生在上一次轮次结束、下一次读输入之前：REPL 已绑定 agent，不在
  // 轮次中途换 harness。
  const profileDir = profile.dir ?? join(baseHome, 'profiles', profileName)
  const profileFileExists = await hasProfileFile(baseHome, profileName)
  let reloadPending = false
  const stopProfileWatch = profileFileExists
    ? watchProfile(profileDir, () => {
      reloadPending = true
    })
    : undefined
  rl = createInterface({ input: stdin, output: stdout, terminal: true })
  rl.on('line', (line: string) => {
    const waiter = lineWaiters.shift()
    if (waiter !== undefined) waiter(line)
    else queuedLines.push(line)
  })
  rl.on('close', () => {
    linesClosed = true
    for (const waiter of lineWaiters.splice(0)) waiter(undefined)
  })

  rl.on('SIGINT', () => {
    if (running) {
      harness.agent.cancel({ kind: 'user' })
      stdout.write('\n[cancelled]\n')
      return
    }
    closing = true
    rl.close()
  })

  stdout.write(`new-harness  session ${harness.sessionId}  ${harness.home}\n`)
  if (harness.planning) stdout.write('[planning on]\n')
  stdout.write('Type a message, /exit to quit.\n')

  while (!closing) {
    // profile 变化在两次输入之间应用：REPL 已经绑定 agent，轮次中途不换。
    if (reloadPending && !running) {
      reloadPending = false
      const reloaded = await reloadProfileHarness({
        baseHome,
        profileName,
        current: harness,
        sessionId: harness.sessionId,
        build: (next, sessionId) => createChatHarness(next, sessionId),
        dispose: async (previous) => {
          // 换 harness 前旧 harness 要 flush 会话尾部：同样是 home 写。
          await withWrite(async () => await previous.dispose(), previous.sessionId)
        },
      })
      if (reloaded.status === 'reloaded') {
        harness = reloaded.harness
        writeProfileWarnings(reloaded.warnings)
        reportHarness(harness)
        bindHarnessEvents(harness)
        stdout.write(`[profile reloaded] ${reloaded.profile.name}  session ${harness.sessionId}\n`)
      } else {
        process.stderr.write(`profile: reload failed: ${reloaded.message}; keeping the current harness\n`)
      }
    }
    let text: string
    {
      const next = await askLine('\n> ')
      if (next === undefined) break
      text = next.trim()
    }
    if (text.length === 0) continue
    if (text === '/exit' || text === '/quit') {
      // 运行中退出先取消当前轮；排队消息随进程一起丢弃（队列只活在进程内）。
      if (running) harness.agent.cancel({ kind: 'user' })
      break
    }
    // 轮次进行中仍然读输入：`/queue` 追加到当前轮之后，`/steer` 注入当前轮下一步，
    // 普通文本也按排队处理（与 Web composer 一致）；其它会新开轮的命令提示改用
    // /queue 或 /steer。
    if (running) {
      if (text.startsWith('/steer ')) {
        const content = text.slice('/steer '.length).trim()
        if (content === '') stdout.write('usage: /steer <text>\n')
        else {
          try {
            const injected = await harness.steerMessage(content)
            stdout.write(injected
              ? '[steered into the running turn]\n'
              : '[steer] no running turn to inject into; use /queue for a new turn\n')
          } catch (error) {
            stdout.write(`[steer] ${describe(error)}\n`)
          }
        }
        continue
      }
      if (text === '/queue') {
        const queued = harness.queuedMessages()
        stdout.write(queued.length === 0
          ? '(queue empty)\n'
          : queued.map((entry) => `${entry.id}  ${entry.content}\n`).join(''))
        continue
      }
      if (text.startsWith('/queue ')) {
        const content = text.slice('/queue '.length).trim()
        if (content === '') {
          stdout.write('usage: /queue <text>\n')
          continue
        }
        try {
          const entry = harness.queueMessage(content)
          stdout.write(`[queued ${entry.id}]\n`)
        } catch (error) {
          stdout.write(`[queue] ${describe(error)}\n`)
        }
        continue
      }
      const immediate = text === '/help' || text === '/session' || text === '/commands'
        || text === '/plan' || text === '/plan off'
        || text === '/jobs' || text.startsWith('/job ')
      if (!immediate) {
        if (text.startsWith('/')) {
          stdout.write('turn-starting commands are unavailable while a turn is running; use /queue <text> or /steer <text>\n')
          continue
        }
        try {
          const entry = harness.queueMessage(text)
          stdout.write(`[queued ${entry.id}]\n`)
        } catch (error) {
          stdout.write(`[queue] ${describe(error)}\n`)
        }
        continue
      }
    }
    if (text === '/help') {
      stdout.write('Commands: /exit, /help, /session, /queue [text], /steer <text>, /jobs, /job <id>, /job kill <id>, /commands, /plan [off|<message>]; custom commands from <home>/commands\n')
      continue
    }
    if (text === '/commands') {
      if (commands.length === 0) stdout.write('(no custom commands)\n')
      else for (const command of commands) stdout.write(`/${command.name}  ${command.description}\n`)
      continue
    }
    if (text === '/session') {
      stdout.write(`${harness.sessionId}\n`)
      continue
    }
    // `/queue` 与 `/steer` 都是会话控制：排队等当前轮结束再跑，steering 注入
    // 当前轮的下一步；两者都不新开一个并行的轮。
    if (text === '/queue') {
      const queued = harness.queuedMessages()
      stdout.write(queued.length === 0
        ? '(queue empty)\n'
        : queued.map((entry) => `${entry.id}  ${new Date(entry.at).toISOString().slice(11, 19)}  ${entry.content}\n`).join(''))
      continue
    }
    if (text.startsWith('/queue ')) {
      const content = text.slice('/queue '.length).trim()
      if (content === '') {
        stdout.write('usage: /queue <text>\n')
        continue
      }
      // 当前没有轮在跑：没有可排的对象，直接作为普通消息发送。
      stdout.write('[no running turn; sending now]\n')
      startTurn(content)
      continue
    }
    if (text.startsWith('/steer ')) {
      const content = text.slice('/steer '.length).trim()
      if (content === '') {
        stdout.write('usage: /steer <text>\n')
        continue
      }
      try {
        const injected = await harness.steerMessage(content)
        stdout.write(injected
          ? '[steered into the running turn]\n'
          : '[steer] no running turn to inject into; start a turn or use /queue\n')
      } catch (error) {
        stdout.write(`[steer] ${describe(error)}\n`)
      }
      continue
    }
    // `/jobs` 列出本进程可见的任务；`/job <id>` 读模型游标后的新输出；
    // `/job kill <id>` 停止并等结算。历史任务在 `new-harness jobs` 里看。
    if (text === '/jobs') {
      const service = liveJobsOf(harness.ctx)
      if (service === undefined) stdout.write('(jobs service is not mounted)\n')
      else stdout.write(renderLiveJobs(service.list(harness.sessionId)))
      continue
    }
    const jobCommand = /^\/job(?:\s+([\s\S]*))?$/.exec(text)
    if (jobCommand !== null) {
      const rest = (jobCommand[1] ?? '').trim()
      const service = liveJobsOf(harness.ctx)
      if (service === undefined) {
        stdout.write('[job] jobs service is not mounted\n')
        continue
      }
      if (rest === '') {
        stdout.write('usage: /job <id> | /job kill <id>\n')
        continue
      }
      if (rest.startsWith('kill ')) {
        const id = rest.slice('kill '.length).trim()
        try {
          const job = await service.kill(id, harness.sessionId, 'cancelled by the user')
          stdout.write(`[job ${job.id}] ${job.status}${job.detail === undefined ? '' : ` · ${job.detail}`}\n`)
        } catch (error) {
          stdout.write(`[job] ${describe(error)}\n`)
        }
        continue
      }
      try {
        const read = service.read(rest, harness.sessionId)
        stdout.write(`[job ${rest}] ${read.job.status}${read.job.detail === undefined ? '' : ` · ${read.job.detail}`}\n`)
        stdout.write(`${read.output}${read.lostBytes > 0 ? `\n[lost ${read.lostBytes} bytes to the output ring]` : ''}\n`)
      } catch (error) {
        stdout.write(`[job] ${describe(error)}\n`)
      }
      continue
    }
    // `/plan` 是内建命令：它切换会话级计划，命令本身绝不作为消息发给模型。
    // `/plan <message>` 先切到计划再发一遍剩下的正文，那一轮按计划请求。
    const planCommand = parsePlanCommand(text)
    if (planCommand !== undefined) {
      if (planCommand.kind === 'message') {
        try {
          await withWrite(async () => await harness.setPlanning(true), harness.sessionId)
          stdout.write('[planning on]\n')
        } catch (error) {
          stdout.write(`[plan] ${describe(error)}\n`)
          continue
        }
        text = planCommand.message
      } else {
        const active = planCommand.kind === 'on'
        try {
          const state = await withWrite(async () => await harness.setPlanning(active), harness.sessionId)
          stdout.write(`[planning ${state ? 'on' : 'off'}]\n`)
        } catch (error) {
          stdout.write(`[plan] ${describe(error)}\n`)
        }
        continue
      }
    } else if (text.startsWith('/')) {
      const match = /^\/(\S+)\s*([\s\S]*)$/.exec(text)
      const command = match === null ? undefined : findCommand(commands, match[1]!)
      if (command === undefined) {
        stdout.write(`unknown command "${text.split(/\s/)[0]}"\n`)
        continue
      }
      text = expandCommand(command, match?.[2] ?? '')
    }
    startTurn(text)
  }

  // 退出前把进行中的轮与排队收尾：脚本一次写入消息后 stdin 就结束，不能把
  // 正在跑的轮连同记录一起拆掉；`/exit` 在运行中会先取消，这里只是等结算。
  if (running) await settleTurns()
  rl.close()
  stopProfileWatch?.()
  // dispose 会 flush 会话尾部：登记后写完就释放；退出再把租约收干净。
  await withWrite(async () => await harness.dispose(), harness.sessionId)
  await lease.close()
}

try {
  await main()
} catch (error) {
  stdout.write(`new-harness: ${describe(error)}\n`)
  process.exitCode = 1
}
