/**
 * chat 子命令的参数解析。
 *
 * @module @new-harness/cli/args/chat
 */

import type { ChatArgs } from '../args.ts'
import { readTokenBudget, readTokenFlag } from './budget.ts'

/**
 * 解析 chat 参数。
 * @param rest - 子命令之后的参数。
 * @returns chat 参数。
 */
export function parseChat(rest: readonly string[]): ChatArgs {
  let resume = false
  let yes = false
  const allow: string[] = []
  const deny: string[] = []
  let sessionId: string | undefined
  let provider: string | undefined
  let model: string | undefined
  let mode: string | undefined
  let reasoningEffort: string | undefined
  let maxTokens: number | undefined
  let maxTotalTokens: number | undefined
  let maxInputTokens: number | undefined
  let maxOutputTokens: number | undefined
  let temperature: number | undefined
  let cwd: string | undefined
  let home: string | undefined
  let title: string | undefined
  let readOnlyTools = false
  let telemetry = false
  let retries: number | undefined
  let sandbox: "windows-low" | undefined
  let profile: string | undefined
  let dumpProfile = false
  let dumpConfig = false
  let dumpConfigSchema = false
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index]!
    const next = (): string => {
      const value = rest[index + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`option "${flag}" needs a value`)
      index += 1
      return value
    }
    switch (flag) {
      case '--resume': {
        resume = true
        const value = rest[index + 1]
        if (value !== undefined && !value.startsWith('--')) {
          sessionId = value
          index += 1
        }
        break
      }
      case '--session':
        sessionId = next()
        break
      case '--provider':
        provider = next()
        break
      case '--model':
        model = next()
        break
      case '--mode': {
        const value = next()
        if (value.trim() === '') throw new Error('--mode must be a non-empty string')
        mode = value.trim()
        break
      }
      case '--reasoning-effort': {
        const value = next()
        if (value.trim() === '') throw new Error('--reasoning-effort must be a non-empty string')
        reasoningEffort = value.trim()
        break
      }
      case '--max-tokens': {
        const value = Number(next())
        if (!Number.isInteger(value) || value <= 0) throw new Error('--max-tokens must be a positive integer')
        maxTokens = value
        break
      }
      case '--temperature': {
        const value = Number(next())
        if (!Number.isFinite(value) || value < 0 || value > 2) {
          throw new Error('--temperature must be a number within [0,2]')
        }
        temperature = value
        break
      }
      case '--max-total-tokens':
        maxTotalTokens = readTokenFlag(next(), '--max-total-tokens')
        break
      case '--max-input-tokens':
        maxInputTokens = readTokenFlag(next(), '--max-input-tokens')
        break
      case '--max-output-tokens':
        maxOutputTokens = readTokenFlag(next(), '--max-output-tokens')
        break
      case '--cwd':
        cwd = next()
        break
      case '--home':
        home = next()
        break
      case '--title':
        title = next()
        break
      case '--read-only-tools':
        readOnlyTools = true
        break
      case '--telemetry':
        telemetry = true
        break
      case '--retries': {
        const value = Number(next())
        if (!Number.isInteger(value) || value < 0) throw new Error('--retries must be a non-negative integer')
        retries = value
        break
      }
      case '--sandbox': {
        const value = next()
        if (value !== 'windows-low') throw new Error('--sandbox only supports windows-low')
        sandbox = value
        break
      }
      case '--profile':
        profile = next()
        break
      case '--dump-profile':
        dumpProfile = true
        break
      case '--dump-config':
        dumpConfig = true
        break
      case '--dump-config-schema':
        dumpConfigSchema = true
        break
      case '--yes':
        yes = true
        break
      case '--allow':
        allow.push(next())
        break
      case '--deny':
        deny.push(next())
        break
      default:
        throw new Error(`unknown option "${flag}"`)
    }
  }
  const budget = readTokenBudget(maxTotalTokens, maxInputTokens, maxOutputTokens)
  return {
    command: 'chat',
    resume,
    yes,
    allow,
    deny,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
    ...(mode === undefined ? {} : { mode }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(home === undefined ? {} : { home }),
    ...(title === undefined ? {} : { title }),
    readOnlyTools,
    telemetry,
    ...(retries === undefined ? {} : { retries }),
    ...(sandbox === undefined ? {} : { sandbox }),
    ...(profile === undefined ? {} : { profile }),
    ...(budget === undefined ? {} : { budget }),
    dumpProfile,
    dumpConfig,
    dumpConfigSchema,
  }
}
