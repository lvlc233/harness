/**
 * up 子命令的参数解析。
 *
 * @module @new-harness/cli/args/up
 */

import type { UpArgs } from '../args.ts'

/** web 壳的缺省监听端口。 */
const DEFAULT_PORT = 4173

/**
 * 解析 up 参数。
 * @param rest - 子命令之后的参数。
 * @returns up 参数。
 */
export function parseUp(rest: readonly string[]): UpArgs {
  let port = DEFAULT_PORT
  let browser = true
  let home: string | undefined
  let model: string | undefined
  let controlPort: number | undefined
  let hostdPort: number | undefined
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index]!
    const next = (): string => {
      const value = rest[index + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`option "${flag}" needs a value`)
      index += 1
      return value
    }
    const portValue = (): number => {
      const text = next()
      const value = Number(text)
      if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`invalid ${flag} ${text}`)
      return value
    }
    switch (flag) {
      case '--port': {
        const text = next()
        const value = Number(text)
        if (!Number.isInteger(value) || value < 0 || value > 65535) throw new Error(`invalid --port ${text}`)
        port = value
        break
      }
      case '--home': home = next(); break
      case '--no-browser': browser = false; break
      case '--model': {
        const value = next()
        if (value.trim() === '') throw new Error('--model must be a non-empty string')
        model = value.trim()
        break
      }
      case '--control-port': controlPort = portValue(); break
      case '--hostd-port': hostdPort = portValue(); break
      default:
        if (flag.startsWith('--')) throw new Error(`unknown option "${flag}" for up`)
        throw new Error(`unexpected argument "${flag}"`)
    }
  }
  return {
    command: 'up',
    port,
    browser,
    ...(home === undefined ? {} : { home }),
    ...(model === undefined ? {} : { model }),
    ...(controlPort === undefined ? {} : { controlPort }),
    ...(hostdPort === undefined ? {} : { hostdPort }),
  }
}
