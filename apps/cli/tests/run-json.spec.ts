/**
 * `run --json` 的契约测试：
 *
 * - 记录事件到 JSON 事件的映射（tool / present / action 的成功与失败形状）；
 * - 一轮真实 run 的事件序列（delta → tool call → tool result → delta → done）；
 * - 失败时先出 error、done 带非零退出码，CLI 进程也以非零退出；
 * - stdout 每行都是可解析的 JSON。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ProviderFactory } from '@new-harness/llm'
import { jsonEventsOf, runJson } from '../src/run-json.ts'
import type { RunJsonEvent } from '../src/run-json.ts'

/** CLI 入口脚本。 */
const CLI = fileURLToPath(new URL('../src/bin.ts', import.meta.url))

/** 仓库根；子进程在这里解析 `--import tsx` 与 node_modules。 */
const REPOSITORY = fileURLToPath(new URL('../../../', import.meta.url))

/** 子进程结果。 */
interface ProcessResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

/**
 * 建一对临时目录，测试结束时删掉。
 * @param prefix - 目录名前缀。
 * @returns 目录与清理函数。
 */
async function workspace(prefix: string): Promise<{ home: string; cwd: string; dispose(): Promise<void> }> {
  const home = await mkdtemp(join(tmpdir(), `${prefix}home-`))
  const cwd = await mkdtemp(join(tmpdir(), `${prefix}cwd-`))
  return {
    home,
    cwd,
    dispose: async () => {
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    },
  }
}

/**
 * 跑一个 CLI 子进程。
 * @param args - 参数。
 * @param cwd - 工作目录。
 * @param env - 环境变量。
 * @returns 退出码与输出。
 */
function runCli(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', CLI, ...args], { cwd, env })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

/**
 * 把 stdout 按行解析成事件。
 * @param output - 子进程 stdout。
 * @returns 事件数组；出现非 JSON 行时抛错。
 */
function parseEvents(output: string): RunJsonEvent[] {
  const lines = output.split('\n').filter((line) => line.length > 0)
  return lines.map((line) => {
    try {
      return JSON.parse(line) as RunJsonEvent
    } catch (error) {
      throw new Error(`stdout line is not JSON: ${JSON.stringify(line)} (${error instanceof Error ? error.message : String(error)})`)
    }
  })
}

test('1) 记录事件映射：tool / present / action 的成功与失败形状，其余事件不输出', () => {
  const recordEvents = [
    {
      seq: 1,
      type: 'assistant/message',
      data: { content: '', toolCalls: [{ callId: 'c1', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
    },
    { seq: 2, type: 'tool/result', data: { callId: 'c1', content: 'hello', isError: false } },
    {
      seq: 3,
      type: 'present/action',
      data: { by: 'agent', reason: '把进度放上来', form: 'ambient', blocks: [{ state: 'diff', params: {} }] },
    },
    { seq: 4, type: 'present/failed', data: { error: '没有这个状态' } },
    { seq: 5, type: 'action/result', data: { action: 'open', title: 'Open', args: { path: 'a.txt' }, receipt: 'opened' } },
    { seq: 6, type: 'action/failed', data: { action: 'open', title: 'Open', args: {}, error: '参数不对' } },
    { seq: 7, type: 'user/message', data: { content: 'hi' } },
    { seq: 8, type: 'turn/start', data: {} },
  ]
  assert.deepEqual(recordEvents.flatMap((event) => jsonEventsOf(event)), [
    { type: 'tool', phase: 'call', callId: 'c1', name: 'read_file', arguments: '{"path":"a.txt"}' },
    { type: 'tool', phase: 'result', callId: 'c1', content: 'hello', isError: false },
    {
      type: 'present',
      ok: true,
      by: 'agent',
      reason: '把进度放上来',
      form: 'ambient',
      blocks: [{ state: 'diff', params: {} }],
    },
    { type: 'present', ok: false, error: '没有这个状态' },
    { type: 'action', ok: true, action: 'open', title: 'Open', args: { path: 'a.txt' }, receipt: 'opened' },
    { type: 'action', ok: false, error: '参数不对', action: 'open', title: 'Open', args: {} },
  ])
})

test('2) 一轮 run 的事件序列：delta → tool call → tool result → delta → done', async () => {
  const dirs = await workspace('cli-run-json-')
  await writeFile(join(dirs.cwd, 'a.txt'), 'hello')
  let calls = 0
  const factory: ProviderFactory = () => ({
    async *stream() {
      calls += 1
      if (calls === 1) {
        yield { type: 'text-delta', text: 'checking' }
        yield { type: 'tool-call', callId: 'c1', name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) }
        yield { type: 'done', finishReason: 'tool-calls' }
        return
      }
      yield { type: 'text-delta', text: 'done' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const events: RunJsonEvent[] = []
  try {
    const result = await runJson('read a.txt', {
      cwd: dirs.cwd,
      home: dirs.home,
      llmFactory: factory,
    }, (event) => events.push(event))
    assert.equal(result.exitCode, 0)
    assert.deepEqual(events.map((event) => event.type), ['delta', 'tool', 'tool', 'delta', 'done'])

    const first = events[0]
    assert.ok(first?.type === 'delta' && first.text === 'checking')
    const call = events[1]
    assert.ok(call?.type === 'tool' && call.phase === 'call' && call.name === 'read_file')
    const toolResult = events[2]
    assert.ok(toolResult?.type === 'tool' && toolResult.phase === 'result' && toolResult.content === 'hello')
    assert.equal(toolResult.isError, false)
    const second = events[3]
    assert.ok(second?.type === 'delta' && second.text === 'done')
    const done = events[4]
    assert.ok(done !== undefined && done.type === 'done')
    assert.equal(done.ok, true)
    assert.equal(done.exitCode, 0)
    assert.equal(done.text, 'done')
    assert.ok(done.sessionId !== undefined && done.sessionId.length > 0)
  } finally {
    await dirs.dispose()
  }
})

test('3) 轮次失败：先写 error，再写 ok=false、exitCode=1 的 done', async () => {
  const dirs = await workspace('cli-run-json-fail-')
  const factory: ProviderFactory = () => ({
    async *stream() {
      throw new Error('model exploded')
    },
  })
  const events: RunJsonEvent[] = []
  try {
    const result = await runJson('hi', { cwd: dirs.cwd, home: dirs.home, llmFactory: factory }, (event) => events.push(event))
    assert.equal(result.exitCode, 1)
    assert.deepEqual(events.map((event) => event.type), ['error', 'done'])
    const error = events[0]
    assert.ok(error?.type === 'error' && error.message.includes('model exploded'))
    const done = events[1]
    assert.ok(done !== undefined && done.type === 'done')
    assert.equal(done.ok, false)
    assert.equal(done.exitCode, 1)
  } finally {
    await dirs.dispose()
  }
})

test('4) CLI 进程：stdout 每行都是 JSON，缺 key 失败时 error + done 且退出码非零', async () => {
  const dirs = await workspace('cli-run-json-cli-')
  try {
    const result = await runCli(
      ['run', '--json', '1+1', '--home', dirs.home],
      REPOSITORY,
      { ...process.env, DEEPSEEK_API_KEY: '', DEEPSEEK_BASE_URL: 'http://127.0.0.1:1' },
    )
    assert.equal(result.code, 1)
    const events = parseEvents(result.stdout)
    const done = events.at(-1)
    assert.ok(done !== undefined && done.type === 'done')
    assert.equal(done.ok, false)
    assert.equal(done.exitCode, 1)
    const error = events.find((event) => event.type === 'error')
    assert.ok(error !== undefined && error.message.includes('api key is missing'))
  } finally {
    await dirs.dispose()
  }
})
