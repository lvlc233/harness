#!/usr/bin/env node
/** Atelier host CLI。 */
import { startAtelierHost } from './server.ts'

/**
 * 解析一个选项值。
 * @param args - 参数。
 * @param name - 选项名。
 * @returns 值。
 */
function valueOf(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name)
  return index < 0 ? undefined : args[index + 1]
}

const args = process.argv.slice(2)
const portText = valueOf(args, '--port')
const host = await startAtelierHost({
  ...(portText === undefined ? {} : { port: Number(portText) }),
  ...(valueOf(args, '--home') === undefined ? {} : { home: valueOf(args, '--home') }),
  ...(valueOf(args, '--cwd') === undefined ? {} : { cwd: valueOf(args, '--cwd') }),
  ...(valueOf(args, '--dist') === undefined ? {} : { dist: valueOf(args, '--dist') }),
})
process.stdout.write(`atelier host ${host.url}\nsession ${host.sessionId}\n`)
const stop = async (): Promise<void> => {
  await host.close()
  process.exit(0)
}
process.on('SIGINT', () => { void stop() })
process.on('SIGTERM', () => { void stop() })
