/**
 * 演示 LLM provider 配置面：建一个 harness，打印 provider 目录与配置 warning。
 *
 * 默认在系统临时目录里新建 home 与 cwd，并写一份演示用 `llm.json`：覆盖
 * deepseek 的模型元数据、给 openai 加一个本机模型、再放一个未挂载的 provider
 * 与一个缺 id 的模型条目，让「配置覆盖」与「warning 带路径」直接可见。
 * 显式给 `--home` 时只读那个目录的配置，不写任何文件。
 *
 * 不调用模型，也不需要 API key：provider 只在真正发起调用时才构建。
 *
 * @module scripts/llm-providers
 */

import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHarness } from '@new-harness/base'
import type { LlmModelInfo } from '@new-harness/llm'

/** 演示配置：两项覆盖、一个未知 provider、一个坏模型条目。 */
const DEMO_CONFIG = {
  schemaVersion: 1,
  providers: {
    deepseek: {
      models: [
        {
          id: 'deepseek-chat',
          label: 'DeepSeek Chat (demo)',
          contextWindow: 65536,
          maxOutputTokens: 8192,
        },
        {
          id: 'deepseek-reasoner',
          label: 'DeepSeek Reasoner',
          reasoningEfforts: [{ id: 'high', label: 'High' }],
        },
      ],
    },
    openai: {
      baseURL: 'http://127.0.0.1:11434/v1',
      apiKeyEnv: 'LOCAL_LLM_KEY',
      models: [
        { id: 'llama3.2', label: 'Llama 3.2 (local)', inputModalities: ['text', 'image'] },
        { label: 'this entry has no id' },
      ],
    },
    'local-proxy': { baseURL: 'https://llm.example.invalid/v1' },
  },
}

/** 解析出的命令行参数。 */
interface Args {
  /** 显式 home；省略时用临时目录。 */
  readonly home?: string
  /** 为真时按 JSON 输出。 */
  readonly json: boolean
}

/**
 * 解析脚本参数。
 * @param argv - 去掉 node 与脚本路径后的参数列表。
 * @returns home 与 JSON 开关。
 */
function parseArgs(argv: readonly string[]): Args {
  let home: string | undefined
  let json = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--home') {
      const value = argv[index + 1]
      if (value === undefined) throw new Error('--home needs a directory')
      home = value
      index += 1
      continue
    }
    if (arg.startsWith('--home=')) {
      home = arg.slice('--home='.length)
      continue
    }
    throw new Error(`unknown argument: ${arg}`)
  }
  return { ...(home === undefined ? {} : { home }), json }
}

/**
 * 把一个模型元数据压成一行可读文本。
 * @param model - 模型元数据。
 * @returns 形如 `deepseek-chat (DeepSeek Chat, contextWindow=65536)` 的文本。
 */
function describeModel(model: LlmModelInfo): string {
  const details: string[] = []
  if (model.label !== undefined) details.push(model.label)
  if (model.contextWindow !== undefined) details.push(`contextWindow=${model.contextWindow}`)
  if (model.maxOutputTokens !== undefined) details.push(`maxOutputTokens=${model.maxOutputTokens}`)
  if (model.reasoningEfforts !== undefined) {
    details.push(`efforts=${model.reasoningEfforts.map((effort) => effort.id).join('|')}`)
  }
  if (model.inputModalities !== undefined) {
    details.push(`input=${model.inputModalities.join('|')}`)
  }
  return details.length === 0 ? model.id : `${model.id} (${details.join(', ')})`
}

/**
 * 脚本入口：组装 harness，打印 provider 视图与配置 warning，然后释放。
 */
async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  let home: string
  let cwd: string
  if (args.home === undefined) {
    home = await mkdtemp(join(tmpdir(), 'harness-llm-home-'))
    cwd = await mkdtemp(join(tmpdir(), 'harness-llm-cwd-'))
    await writeFile(join(home, 'llm.json'), JSON.stringify(DEMO_CONFIG, null, 2) + '\n', 'utf8')
  } else {
    home = resolve(args.home)
    cwd = process.cwd()
  }
  const harness = await createHarness({ home, cwd })
  try {
    const providers = harness.ctx.llm.listProviders()
    if (args.json) {
      process.stdout.write(JSON.stringify({ home, providers, warnings: harness.llmWarnings }, null, 2) + '\n')
      return
    }
    const lines = [`llm providers (home: ${home})`]
    for (const provider of providers) {
      const models = provider.models.length === 0
        ? '(none)'
        : provider.models.map(describeModel).join('; ')
      lines.push(
        `- ${provider.id}: ${provider.label ?? provider.id}; configured=${provider.configured}; models: ${models}`,
      )
      if (provider.error !== undefined) lines.push(`  error: ${provider.error}`)
    }
    lines.push(`warnings (${harness.llmWarnings.length}):`)
    if (harness.llmWarnings.length === 0) lines.push('  (none)')
    for (const warning of harness.llmWarnings) lines.push(`  - ${warning}`)
    process.stdout.write(lines.join('\n') + '\n')
  } finally {
    await harness.dispose()
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`llm-providers: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
