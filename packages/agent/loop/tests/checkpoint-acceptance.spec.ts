/**
 * 检查点验收：恢复未知工具结果、检查点失败 fail-closed、正常会话路径。
 *
 * 只通过公开入口（createHarness / ctx.sessionPersistence 实例）驱动，不读实现。
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHarness } from '@new-harness/base'
import type { Message, RecordEvent } from '@new-harness/record'
import type { StreamEvent } from '@new-harness/llm'

/** 关掉与检查点无关的重型行，保持验收快速且无网络。 */
const LIGHT_OPTIONS = {
  plugins: false,
  skills: false,
  mcp: false,
  lsp: false,
  subagents: false,
  team: false,
  schedule: false,
  feedback: false,
  goal: false,
  memory: false,
  sessionTools: false,
  instructions: false,
  environment: false,
} as const

interface ToolResultData {
  callId: string
  content: string
  isError?: boolean
}

interface CheckpointFailedData {
  barrier: string
  error: string
}

interface TurnEndData {
  steps: number
  outcome: 'completed' | 'failed' | 'cancelled'
}

/** 工具结果事件的数据，按事件类型过滤后使用。 */
function toolResults(events: readonly RecordEvent[]): ToolResultData[] {
  return events.filter((event) => event.type === 'tool/result').map((event) => event.data as ToolResultData)
}

/** 落盘文件按行解析成 header + 事件。 */
async function readSessionFile(home: string, sessionId: string): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(join(home, 'sessions', `${sessionId}.jsonl`), 'utf8')
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

/** 建一个 session 目录并落下 header + 事件；返回文件路径。 */
async function writeSessionFile(
  home: string,
  sessionId: string,
  events: Array<{ type: string; data: unknown }>,
): Promise<string> {
  const header = {
    format: 'new-harness.session',
    // 当前格式版本；旧版本在 open 时由 persistence 的严格门拒绝。
    version: 3,
    recordId: sessionId,
    meta: {},
    session: {
      createdAt: Date.now(),
      provider: 'deepseek',
      model: 'deepseek-chat',
      // 当前格式建会话时必写 mode；恢复一个缺 mode 的会话会直接报错。
      mode: 'react',
      title: 'checkpoint acceptance fixture',
    },
  }
  const lines = [header, ...events.map((event, seq) => ({ seq, time: Date.now(), ...event }))]
  await mkdir(join(home, 'sessions'), { recursive: true })
  const file = join(home, 'sessions', `${sessionId}.jsonl`)
  await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8')
  return file
}

/** 会写副作用文件的命令；只用于证明恢复不会执行工具。 */
function sideEffectCommand(file: string): string {
  return `node -e "require('fs').writeFileSync('${file}','x')"`
}

test('恢复按 tool/call 区分悬空调用：有 tool/call 记 TOOL_OUTCOME_UNKNOWN，没有记 TOOL_NOT_STARTED', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-checkpoint-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'harness-checkpoint-cwd-'))
  const sessionId = 'session-checkpoint-dangling'
  try {
    await writeSessionFile(home, sessionId, [
      {
        type: 'assistant/message',
        data: {
          content: '',
          toolCalls: [
            { callId: 'call-done', name: 'run_command', arguments: JSON.stringify({ command: sideEffectCommand('done-side-effect.txt') }) },
            { callId: 'call-started', name: 'run_command', arguments: JSON.stringify({ command: sideEffectCommand('started-side-effect.txt') }) },
            { callId: 'call-not-started', name: 'run_command', arguments: JSON.stringify({ command: sideEffectCommand('not-started-side-effect.txt') }) },
          ],
        },
      },
      { type: 'tool/result', data: { callId: 'call-done', content: 'exit 0', isError: false } },
      // call-started 已经开始（tool/call 落盘），但没有结果；call-not-started 连开始都没有。
      { type: 'tool/call', data: { callId: 'call-started', name: 'run_command' } },
    ])

    const first = await createHarness({ cwd, home, sessionId, ...LIGHT_OPTIONS })
    let eventCountAfterFirstOpen = 0
    let diskAfterFirstOpen: Array<Record<string, unknown>> = []
    try {
      const events = first.record.events()
      eventCountAfterFirstOpen = events.length
      const started = toolResults(events).filter((result) => result.callId === 'call-started')
      assert.equal(started.length, 1, '已开始的调用应当恰好补一条 tool/result')
      assert.equal(started[0].isError, true)
      assert.ok(started[0].content.startsWith('TOOL_OUTCOME_UNKNOWN:'), '已开始的调用必须以 TOOL_OUTCOME_UNKNOWN: 开头')

      const notStarted = toolResults(events).filter((result) => result.callId === 'call-not-started')
      assert.equal(notStarted.length, 1, '未开始的调用应当恰好补一条 tool/result')
      assert.equal(notStarted[0].isError, true)
      assert.ok(notStarted[0].content.startsWith('TOOL_NOT_STARTED:'), '未开始的调用必须以 TOOL_NOT_STARTED: 开头')

      const completed = toolResults(events).filter((result) => result.callId === 'call-done')
      assert.equal(completed.length, 1, '已有结果的调用不能被追加第二条结果')

      const messages = first.record.deriveMessages()
      const startedMessage = messages.find(
        (message) => message.role === 'tool' && message.callId === 'call-started',
      ) as Message | undefined
      assert.ok(startedMessage, 'deriveMessages 必须包含已开始调用的修复结果')
      if (startedMessage?.role !== 'tool') throw new Error('unreachable')
      assert.ok(startedMessage.content.startsWith('TOOL_OUTCOME_UNKNOWN:'))
      assert.equal(startedMessage.isError, true)
      const notStartedMessage = messages.find(
        (message) => message.role === 'tool' && message.callId === 'call-not-started',
      ) as Message | undefined
      assert.ok(notStartedMessage, 'deriveMessages 必须包含未开始调用的修复结果')
      if (notStartedMessage?.role !== 'tool') throw new Error('unreachable')
      assert.ok(notStartedMessage.content.startsWith('TOOL_NOT_STARTED:'))
      assert.equal(notStartedMessage.isError, true)

      assert.equal(existsSync(join(cwd, 'started-side-effect.txt')), false, '恢复不能执行已开始的工具')
      assert.equal(existsSync(join(cwd, 'not-started-side-effect.txt')), false, '恢复不能执行未开始的工具')
      assert.equal(existsSync(join(cwd, 'done-side-effect.txt')), false, '恢复不能重放已完成工具')
    } finally {
      await first.dispose()
    }

    diskAfterFirstOpen = await readSessionFile(home, sessionId)
    const diskRepairs = diskAfterFirstOpen
      .filter((line) => line.type === 'tool/result')
      .map((line) => line.data as ToolResultData)
    assert.equal(diskRepairs.filter((result) => result.callId === 'call-started').length, 1, '已开始的修复必须落盘')
    assert.ok(
      diskRepairs.find((result) => result.callId === 'call-started')?.content.startsWith('TOOL_OUTCOME_UNKNOWN:'),
    )
    assert.equal(diskRepairs.filter((result) => result.callId === 'call-not-started').length, 1, '未开始的修复必须落盘')
    assert.ok(
      diskRepairs.find((result) => result.callId === 'call-not-started')?.content.startsWith('TOOL_NOT_STARTED:'),
    )
    assert.equal(diskAfterFirstOpen.length, eventCountAfterFirstOpen + 1, '文件应当是 header + 全部事件')

    const second = await createHarness({ cwd, home, sessionId, ...LIGHT_OPTIONS })
    try {
      const events = second.record.events()
      assert.equal(events.length, eventCountAfterFirstOpen, '再次打开不允许重复追加修复事件')
      assert.equal(toolResults(events).filter((result) => result.callId === 'call-started').length, 1)
      assert.equal(toolResults(events).filter((result) => result.callId === 'call-not-started').length, 1)
      assert.equal(toolResults(events).filter((result) => result.callId === 'call-done').length, 1)
    } finally {
      await second.dispose()
    }

    const diskAfterSecondOpen = await readSessionFile(home, sessionId)
    assert.deepEqual(diskAfterSecondOpen, diskAfterFirstOpen, '第二次打开不应修改文件')
  } finally {
    await rm(home, { recursive: true, force: true })
    await rm(cwd, { recursive: true, force: true })
  }
})

test('模型请求前的 checkpoint flush 失败时 fail-closed：不请求模型、不执行工具、turn/end failed', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-checkpoint-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'harness-checkpoint-cwd-'))
  try {
    let modelCalls = 0
    const harness = await createHarness({
      cwd,
      home,
      ...LIGHT_OPTIONS,
      approve: () => false,
      llmFactory: () => ({
        async *stream(): AsyncGenerator<StreamEvent> {
          modelCalls += 1
          yield { type: 'text-delta', text: 'must not be sent' }
          yield { type: 'done', finishReason: 'stop' }
        },
      }),
    })
    const persistence = harness.ctx.sessionPersistence
    const realFlush = persistence.flush.bind(persistence)
    let disposed = false
    try {
      persistence.flush = async () => {
        throw new Error('injected flush failure')
      }
      harness.agent.send({ content: 'hello' })
      await assert.rejects(harness.agent.whenIdle(), /injected flush failure/)

      assert.equal(modelCalls, 0, 'flush 失败后不能发起模型请求')
      const events = harness.record.events()
      const failures = events.filter((event) => event.type === 'checkpoint/failed')
      assert.equal(failures.length, 1, '应当写入恰好一条 checkpoint/failed')
      const failure = failures[0].data as CheckpointFailedData
      assert.ok(['step', 'request', 'tool'].includes(failure.barrier), `barrier 必须是 step/request/tool，实际 ${failure.barrier}`)
      assert.match(failure.error, /injected flush failure/)

      const turnEnds = events.filter((event) => event.type === 'turn/end')
      assert.equal(turnEnds.length, 1)
      assert.equal((turnEnds[0].data as TurnEndData).outcome, 'failed', 'flush 失败必须让本轮 failed')
      assert.equal(events.filter((event) => event.type === 'assistant/message').length, 0)
      assert.equal(events.filter((event) => event.type === 'tool/result').length, 0)
      assert.equal(existsSync(join(cwd, 'tool-side-effect.txt')), false)

      persistence.flush = realFlush
      await harness.dispose()
      disposed = true

      const disk = await readSessionFile(home, harness.sessionId)
      assert.ok(
        disk.some((line) => line.type === 'checkpoint/failed'),
        'checkpoint/failed 必须随会话落盘',
      )
      const diskEnd = disk.filter((line) => line.type === 'turn/end').at(-1)
      assert.equal((diskEnd?.data as TurnEndData | undefined)?.outcome, 'failed')
    } finally {
      persistence.flush = realFlush
      if (!disposed) await harness.dispose()
    }
  } finally {
    await rm(home, { recursive: true, force: true })
    await rm(cwd, { recursive: true, force: true })
  }
})

test('正常工具轮没有 checkpoint/failed、没有额外 tool/result，事件序列与正常路径一致', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-checkpoint-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'harness-checkpoint-cwd-'))
  try {
    let calls = 0
    const harness = await createHarness({
      cwd,
      home,
      ...LIGHT_OPTIONS,
      approve: () => false,
      llmFactory: () => ({
        async *stream(): AsyncGenerator<StreamEvent> {
          calls += 1
          if (calls === 1) {
            yield {
              type: 'tool-call',
              callId: 'call-write',
              name: 'write_file',
              arguments: JSON.stringify({ path: 'normal.txt', content: 'ok' }),
            }
            yield { type: 'done', finishReason: 'tool-calls' }
            return
          }
          yield { type: 'text-delta', text: 'done' }
          yield { type: 'done', finishReason: 'stop' }
        },
      }),
    })
    try {
      harness.agent.send({ content: 'write the file' })
      await harness.agent.whenIdle()

      const events = harness.record.events()
      assert.deepEqual(
        events.map((event) => event.type),
        [
          'turn/start',
          'user/message',
          'step/start',
          'request/header',
          'request/snapshot',
          'assistant/attempt',
          'assistant/message',
          'tool/call',
          'tool/result',
          'step/end',
          'step/start',
          'request/header',
          'request/snapshot',
          'assistant/attempt',
          'assistant/message',
          'step/end',
          'turn/end',
        ],
        '正常工具轮的持久化事件序列',
      )
      assert.equal(events.filter((event) => event.type === 'checkpoint/failed').length, 0)
      assert.equal(events.filter((event) => event.type === 'tool/result').length, 1)
      const result = toolResults(events)[0]
      assert.equal(result.callId, 'call-write')
      assert.ok(!result.content.startsWith('TOOL_OUTCOME_UNKNOWN:'), '正常路径不能出现恢复结果')
      assert.equal(result.isError, undefined)

      const turnEnd = events.filter((event) => event.type === 'turn/end').at(-1)
      assert.equal((turnEnd?.data as TurnEndData).outcome, 'completed')
      assert.equal(calls, 2, '工具结果必须回到下一轮模型请求')
      assert.equal(await readFile(join(cwd, 'normal.txt'), 'utf8'), 'ok')
    } finally {
      await harness.dispose()
    }
  } finally {
    await rm(home, { recursive: true, force: true })
    await rm(cwd, { recursive: true, force: true })
  }
})
