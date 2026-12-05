/**
 * run 子命令的参数解析。
 *
 * @module @new-harness/cli/args/run
 */

import type { RunArgs } from '../args.ts'
import { readTokenBudget, readTokenFlag } from './budget.ts'

/**
 * 解析 run 参数。
 * @param rest - 子命令之后的参数。
 * @returns run 参数。
 */
export function parseRun(rest: readonly string[]): RunArgs {
    let json = false
    let resume = false
    let yes = false
    let readOnlyTools = false
    let telemetry = false
    let retries: number | undefined
  let sandbox: "windows-low" | undefined
    let profile: string | undefined
    let dumpProfile = false
    let dumpConfig = false
    let dumpConfigSchema = false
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
    let prompt: string | undefined
    for (let index = 0; index < rest.length; index += 1) {
      const flag = rest[index]!
      const next = (): string => {
        const value = rest[index + 1]
        if (value === undefined || value.startsWith('--')) throw new Error(`option "${flag}" needs a value`)
        index += 1
        return value
      }
      switch (flag) {
        case '--json': json = true; break
        case '--resume': resume = true; break
        case '--yes': yes = true; break
        case '--read-only-tools': readOnlyTools = true; break
        case '--telemetry': telemetry = true; break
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
        case '--session': sessionId = next(); break
        case '--profile': profile = next(); break
        case '--dump-profile': dumpProfile = true; break
        case '--dump-config': dumpConfig = true; break
        case '--dump-config-schema': dumpConfigSchema = true; break
        case '--provider': provider = next(); break
        case '--model': model = next(); break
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
        case '--max-total-tokens':
          maxTotalTokens = readTokenFlag(next(), '--max-total-tokens')
          break
        case '--max-input-tokens':
          maxInputTokens = readTokenFlag(next(), '--max-input-tokens')
          break
        case '--max-output-tokens':
          maxOutputTokens = readTokenFlag(next(), '--max-output-tokens')
          break
        case '--temperature': {
          const value = Number(next())
          if (!Number.isFinite(value) || value < 0 || value > 2) {
            throw new Error('--temperature must be a number within [0,2]')
          }
          temperature = value
          break
        }
        case '--cwd': cwd = next(); break
        case '--home': home = next(); break
        case '--title': title = next(); break
        default:
          if (flag.startsWith('--')) throw new Error(`unknown option "${flag}" for run`)
          if (prompt !== undefined) throw new Error(`unexpected argument "${flag}"`)
          prompt = flag
      }
    }
    // dump 只读清单，不需要 prompt：`run --dump-config` 单独可用。
    if (prompt === undefined && !dumpProfile && !dumpConfig && !dumpConfigSchema) {
      throw new Error('run needs a prompt')
    }
    const budget = readTokenBudget(maxTotalTokens, maxInputTokens, maxOutputTokens)
    return {
      command: 'run',
      prompt: prompt ?? '',
      json,
      resume,
      yes,
      readOnlyTools,
      telemetry,
      ...(retries === undefined ? {} : { retries }),
      ...(sandbox === undefined ? {} : { sandbox }),
      ...(profile === undefined ? {} : { profile }),
      ...(budget === undefined ? {} : { budget }),
      dumpProfile,
      dumpConfig,
      dumpConfigSchema,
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
    }
}
