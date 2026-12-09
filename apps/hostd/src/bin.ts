#!/usr/bin/env node
/**
 * `new-harness-hostd`：一个 home 一个宿主守护进程。
 *
 * 拥有 record store、session host 与 capability daemon；studio/TUI 通过
 * `<home>/records/daemon.json` 发现它。它不伺服任何 UI 产物，也不依赖壳进程存活。
 *
 * @module @new-harness/hostd/bin
 */

import { startHostd } from './hostd.ts'
import { createTavilySearch } from '@new-harness/search-tavily'
import { createSearxngSearch } from '@new-harness/search-searxng'
import { resolveHarnessHome } from '@new-harness/home-paths'
import { DEFAULT_PROFILE_NAME, dumpProfile, loadProfile } from '@new-harness/profile'

/**
 * 把任意错误压成一行可读文本。
 * @param error - 捕获到的错误。
 * @returns 错误消息或字符串化结果。
 */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 解析一个可重复的选项值。
 * @param args - 原始参数。
 * @param name - 选项名。
 * @returns 值。
 */
function valueOf(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name)
  if (index < 0) return undefined
  return args[index + 1]
}

/**
 * 启动并等待退出信号。
 * @returns 关闭后 resolve。
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(`new-harness-hostd [options]

  --port <n>       listen port (default 4175, 0 = random)
  --home <dir>     base harness home (default .harness)
  --cwd <dir>      working directory for tools
  --model <name>   model (default deepseek-chat)
  --mode <id>      agent mode id (builtin or <home>/modes/<id>.md; default react)
  --profile <name> capability profile from <home>/profiles/<name>/profile.json (default: default)
  --title <text>   session title
  --switch-policy <hybrid|dynamic>  default mode-switch policy (default hybrid)
  --yes            allow shell commands without approval
  --token <secret> require Bearer token (or HARNESS_HOSTD_TOKEN)
  --dump-profile   print the resolved profile as JSON and exit
`)
    return
  }
  const portText = valueOf(args, '--port')
  const port = portText === undefined ? undefined : Number(portText)
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
    throw new Error(`invalid --port ${portText}`)
  }
  const profileName = valueOf(args, '--profile') ?? DEFAULT_PROFILE_NAME
  const switchPolicyText = valueOf(args, '--switch-policy')
  if (switchPolicyText !== undefined && switchPolicyText !== 'hybrid' && switchPolicyText !== 'dynamic') {
    throw new Error(`invalid --switch-policy ${switchPolicyText}; expected hybrid or dynamic`)
  }
  if (args.includes('--dump-profile')) {
    const home = valueOf(args, '--home')
      ?? resolveHarnessHome(process.env, valueOf(args, '--cwd') ?? process.cwd())
    const profile = await loadProfile(home, profileName)
    for (const warning of profile.warnings) process.stderr.write(`profile: ${warning}\n`)
    process.stdout.write(dumpProfile(profile) + '\n')
    return
  }
  const host = await startHostd({
    ...(port === undefined ? {} : { port }),
    ...(valueOf(args, '--home') === undefined ? {} : { home: valueOf(args, '--home') }),
    ...(valueOf(args, '--cwd') === undefined ? {} : { cwd: valueOf(args, '--cwd') }),
    ...(valueOf(args, '--model') === undefined ? {} : { route: { provider: 'deepseek', model: valueOf(args, '--model')! } }),
    ...(valueOf(args, '--mode') === undefined ? {} : { mode: valueOf(args, '--mode')! }),
    ...(profileName === DEFAULT_PROFILE_NAME ? {} : { profile: profileName }),
    ...(switchPolicyText === undefined ? {} : { switchPolicy: switchPolicyText }),
    ...(valueOf(args, '--title') === undefined ? {} : { title: valueOf(args, '--title') }),
    ...(args.includes('--yes') ? { yes: true } : {}),
    ...(valueOf(args, '--token') === undefined
      ? (process.env.HARNESS_HOSTD_TOKEN === undefined ? {} : { token: process.env.HARNESS_HOSTD_TOKEN })
      : { token: valueOf(args, '--token') }),
    ...(process.env.TAVILY_API_KEY !== undefined
      ? { search: createTavilySearch() }
      : process.env.SEARXNG_URL !== undefined
        ? { search: createSearxngSearch() }
        : {}),
  })
  process.stdout.write(`new-harness hostd  ${host.url}\nsession ${host.sessionId}\n`)
  const stop = async (): Promise<void> => {
    await host.close()
    process.exit(0)
  }
  process.on('SIGINT', () => { void stop() })
  process.on('SIGTERM', () => { void stop() })
}

try {
  await main()
} catch (error) {
  process.stderr.write(`new-harness-hostd: ${describe(error)}\n`)
  process.exitCode = 1
}
