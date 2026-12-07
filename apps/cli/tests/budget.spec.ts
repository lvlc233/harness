/**
 * CLI 预算契约：
 *
 * - `chat` / `run` 解析 `--max-total-tokens` / `--max-input-tokens` / `--max-output-tokens`；
 * - 分项必须配合 total，非法值直接报错；
 * - `usage` 命令显示会话预算与已用 token（有/无预算两种形状、JSON 输出）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SESSION_FORMAT_VERSION } from '@new-harness/session-persistence-jsonl'
import { parseArgs } from '../src/args.ts'

/**
 * 解析一组参数并断言是 chat/run，取其预算。
 * @param argv - 参数。
 * @returns 解析结果里的 budget。
 */
function parsedBudget(argv: readonly string[]): unknown {
  const parsed = parseArgs(argv)
  if ('help' in parsed) throw new Error('unexpected help')
  return 'budget' in parsed ? parsed.budget : undefined
}

test('1) chat/run 解析预算 flag：total 必填，分项可选', () => {
  assert.deepEqual(parsedBudget(['chat', '--max-total-tokens', '100']), { maxTotalTokens: 100 })
  assert.deepEqual(
    parsedBudget(['chat', '--max-total-tokens', '100', '--max-input-tokens', '40', '--max-output-tokens', '30']),
    { maxTotalTokens: 100, maxInputTokens: 40, maxOutputTokens: 30 },
  )
  assert.deepEqual(
    parsedBudget(['run', 'prompt', '--max-total-tokens', '50', '--max-input-tokens', '20']),
    { maxTotalTokens: 50, maxInputTokens: 20 },
  )
  assert.equal(parsedBudget(['chat']), undefined)
})

test('2) 非法预算 flag：分项缺 total、非正整数都报错', () => {
  assert.throws(
    () => parseArgs(['chat', '--max-input-tokens', '10']),
    /--max-input-tokens\/--max-output-tokens require --max-total-tokens/,
  )
  assert.throws(
    () => parseArgs(['run', 'prompt', '--max-output-tokens', '10']),
    /require --max-total-tokens/,
  )
  assert.throws(
    () => parseArgs(['chat', '--max-total-tokens', '0']),
    /--max-total-tokens must be a positive integer/,
  )
  assert.throws(
    () => parseArgs(['run', 'prompt', '--max-total-tokens', '1.5']),
    /--max-total-tokens must be a positive integer/,
  )
})

/** 子进程调用结果。 */
interface ProcessResult {
  /** 退出码。 */
  readonly code: number | null
  /** stdout。 */
  readonly stdout: string
  /** stderr。 */
  readonly stderr: string
}

/**
 * 跑一个子进程并收集输出。
 * @param args - 参数（可执行文件是当前 node）。
 * @param cwd - 子进程工作目录。
 * @returns 退出码与输出。
 */
function runNode(args: readonly string[], cwd: string): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...args], { cwd })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

/**
 * 写一个带预算会话头与会话事件的 JSONL 文件。
 * @param home - harness home。
 * @param id - 会话 id。
 * @param budget - 会话头里的预算；省略表示不设预算。
 */
async function writeSession(home: string, id: string, budget?: { maxTotalTokens: number; maxInputTokens?: number }): Promise<void> {
  await mkdir(join(home, 'sessions'), { recursive: true })
  const header = {
    format: 'new-harness.session',
    version: SESSION_FORMAT_VERSION,
    recordId: id,
    meta: {},
    session: {
      createdAt: Date.now(),
      ...(budget === undefined ? {} : { budget }),
    },
  }
  const events = [
    { seq: 0, time: 1, type: 'turn/start', data: { input: 'hi' } },
    { seq: 1, time: 2, type: 'user/message', data: { content: 'hi' } },
    { seq: 2, time: 3, type: 'step/start', data: { index: 1 } },
    { seq: 3, time: 4, type: 'request/header', data: { step: 1, provider: 'deepseek', model: 'deepseek-chat' } },
    // token 用量属于真实 provider 调用，记在 assistant/attempt；assistant/message 不再带 usage。
    {
      seq: 4,
      time: 5,
      type: 'assistant/attempt',
      data: {
        step: 1,
        attempt: 1,
        provider: 'deepseek',
        model: 'deepseek-chat',
        outcome: 'completed',
        usage: { inputTokens: 4, outputTokens: 2 },
      },
    },
    { seq: 5, time: 6, type: 'assistant/message', data: { content: 'ok' } },
    { seq: 6, time: 7, type: 'step/end', data: { index: 1, toolCalls: 0 } },
    { seq: 7, time: 8, type: 'turn/end', data: { steps: 1, outcome: 'completed' } },
  ]
  const lines = [JSON.stringify(header), ...events.map((event) => JSON.stringify(event))]
  await writeFile(join(home, 'sessions', `${id}.jsonl`), `${lines.join('\n')}\n`, 'utf8')
}

test('3) usage 命令：有预算时显示上限、已用与剩余（文本与 JSON）', async () => {
  const home = await mkdtemp(join(tmpdir(), 'cli-budget-home-'))
  await writeSession(home, 'budget-demo', { maxTotalTokens: 10, maxInputTokens: 8 })
  const repository = fileURLToPath(new URL('../../../', import.meta.url))
  const cli = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
  try {
    const text = await runNode(['--import', 'tsx', cli, 'usage', '--home', home, '--session', 'budget-demo'], repository)
    assert.equal(text.code, 0, text.stderr)
    assert.match(text.stdout, /^usage {2}budget-demo {2}calls=1 {2}input=4 {2}output=2$/m)
    assert.match(text.stdout, /^budget {2}total=10 input=8 {2}used-input=4 {2}used-output=2 {2}used-total=6 {2}remaining=4$/m)

    const json = await runNode(
      ['--import', 'tsx', cli, 'usage', '--home', home, '--session', 'budget-demo', '--json'],
      repository,
    )
    assert.equal(json.code, 0, json.stderr)
    const parsed = JSON.parse(json.stdout) as {
      calls: number
      budget?: { maxTotalTokens: number; maxInputTokens?: number }
      usage: { inputTokens: number; outputTokens: number; totalTokens: number }
      remaining?: number
    }
    assert.equal(parsed.calls, 1)
    assert.deepEqual(parsed.budget, { maxTotalTokens: 10, maxInputTokens: 8 })
    assert.deepEqual(parsed.usage, { inputTokens: 4, outputTokens: 2, totalTokens: 6 })
    assert.equal(parsed.remaining, 4)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('4) usage 命令：没有预算时显示 budget none，JSON 不带 budget 字段', async () => {
  const home = await mkdtemp(join(tmpdir(), 'cli-budget-home-'))
  await writeSession(home, 'no-budget')
  const repository = fileURLToPath(new URL('../../../', import.meta.url))
  const cli = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
  try {
    const text = await runNode(['--import', 'tsx', cli, 'usage', '--home', home, '--session', 'no-budget'], repository)
    assert.equal(text.code, 0, text.stderr)
    assert.match(text.stdout, /^budget {2}none$/m)

    const json = await runNode(
      ['--import', 'tsx', cli, 'usage', '--home', home, '--session', 'no-budget', '--json'],
      repository,
    )
    assert.equal(json.code, 0, json.stderr)
    const parsed = JSON.parse(json.stdout) as Record<string, unknown>
    assert.equal(parsed.budget, undefined)
    assert.deepEqual(parsed.usage, { inputTokens: 4, outputTokens: 2, totalTokens: 6 })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
