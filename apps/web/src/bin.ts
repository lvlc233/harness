#!/usr/bin/env node
/**
 * `new-harness-web`：启动最小 Web host 并打印地址。
 *
 * @module @new-harness/web/bin
 */

import { startWebHost } from './server.ts'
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
    process.stdout.write(`new-harness-web [options]

  --port <n>       listen port (default 4173, 0 = random)
  --host <addr>    listen address (default 127.0.0.1; anything else needs --token)
  --home <dir>     base harness home (default .harness); a non-default profile keeps its sessions/settings/plugins in <home>/profiles/<name>
  --cwd <dir>      working directory for tools
  --model <name>   model (default deepseek-chat)
  --mode <id>      agent mode id (builtin or <home>/modes/<id>.md; default react)
  --profile <name> capability profile from <home>/profiles/<name>/profile.json (default: default)
  --dump-profile   print the resolved profile as JSON and exit
  --title <text>   session title
  --yes            allow shell commands without approval
  --token <secret> require Bearer token (or HARNESS_WEB_TOKEN)
`)
    return
  }
  const portText = valueOf(args, '--port')
  const port = portText === undefined ? undefined : Number(portText)
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
    throw new Error(`invalid --port ${portText}`)
  }
  const profileName = valueOf(args, '--profile') ?? DEFAULT_PROFILE_NAME
  if (args.includes('--dump-profile')) {
    // 与服务端一致：相对 home 以 cwd 为基准解析，cwd 缺省为进程目录。
    const home = valueOf(args, '--home')
      ?? resolveHarnessHome(process.env, valueOf(args, '--cwd') ?? process.cwd())
    const profile = await loadProfile(home, profileName)
    for (const warning of profile.warnings) process.stderr.write(`profile: ${warning}\n`)
    process.stdout.write(dumpProfile(profile) + '\n')
    return
  }
  const bindHost = valueOf(args, '--host')
  const host = await startWebHost({
    ...(port === undefined ? {} : { port }),
    ...(bindHost === undefined ? {} : { host: bindHost }),
    ...(valueOf(args, '--home') === undefined ? {} : { home: valueOf(args, '--home') }),
    ...(valueOf(args, '--cwd') === undefined ? {} : { cwd: valueOf(args, '--cwd') }),
    ...(valueOf(args, '--model') === undefined ? {} : { route: { provider: 'deepseek', model: valueOf(args, '--model')! } }),
    ...(valueOf(args, '--mode') === undefined ? {} : { mode: valueOf(args, '--mode')! }),
    ...(profileName === DEFAULT_PROFILE_NAME ? {} : { profile: profileName }),
    ...(valueOf(args, '--title') === undefined ? {} : { title: valueOf(args, '--title') }),
    ...(args.includes('--yes') ? { yes: true } : {}),
    ...(valueOf(args, '--token') === undefined ? {} : { token: valueOf(args, '--token') }),
    ...(process.env.TAVILY_API_KEY !== undefined
      ? { search: createTavilySearch() }
      : process.env.SEARXNG_URL !== undefined
        ? { search: createSearxngSearch() }
        : {}),
  })
  process.stdout.write(`new-harness web  ${host.url}\nsession ${host.sessionId}\n`)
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
  process.stderr.write(`new-harness-web: ${describe(error)}\n`)
  process.exitCode = 1
}
