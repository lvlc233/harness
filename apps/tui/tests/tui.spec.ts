/**
 * FakeTerminal 集成：真实组装（core bundle）+ 脚本化 provider，喂按键并断言帧、
 * 审批往返、退出时恢复终端与 dispose 次数。不联网、不依赖 TTY。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '@new-harness/base'
import type { Harness } from '@new-harness/base'
import type { LlmProvider, ProviderFactory, StreamEvent } from '@new-harness/llm'
import type { ResolvedProfile } from '@new-harness/profile'
import type { ToolDefinition } from '@new-harness/tools'
import { runTui } from '../src/main.ts'
import { FakeTerminal } from '../src/terminal.ts'

/** 只装 core 行的 profile：审批、工具注册表与 agent loop 都在，不挂文件/shell 工具。 */
const TEST_PROFILE: ResolvedProfile = Object.freeze({
  name: 'tui-test',
  entry: 'chat',
  bundles: Object.freeze(['@new-harness/bundle-core']),
  compose: Object.freeze([]),
  rows: Object.freeze([]),
  warnings: Object.freeze([]),
})

/** 一次脚本化模型回复。 */
interface ScriptedReply {
  /** 流式正文分片。 */
  readonly chunks?: readonly string[]
  /** 请求的工具调用。 */
  readonly toolCalls?: readonly {
    readonly callId: string
    readonly name: string
    readonly arguments: string
  }[]
}

/**
 * 按调用序号回放的 provider 工厂。
 * @param replies - 每次模型调用的回复；用完再调用会报错。
 * @returns provider 工厂。
 */
function scriptedProvider(replies: readonly ScriptedReply[]): ProviderFactory {
  let call = 0
  return (): LlmProvider => ({
    async *stream(): AsyncGenerator<StreamEvent> {
      const reply = replies[call]
      call += 1
      if (reply === undefined) {
        throw new Error(`scripted provider exhausted after ${replies.length} call(s)`)
      }
      for (const chunk of reply.chunks ?? []) yield { type: 'text-delta', text: chunk }
      for (const tool of reply.toolCalls ?? []) yield { type: 'tool-call', ...tool }
      yield {
        type: 'done',
        finishReason: (reply.toolCalls?.length ?? 0) > 0 ? 'tool-calls' : 'stop',
      }
    },
  })
}

/**
 * 在 agent 的 scoped 工具视图里声明一个只问审批、不碰文件系统的工具。
 * @param harness - 目标 harness。
 * @param cwd - 展示给审批请求的工作目录。
 */
function declareApprovalTool(harness: Harness, cwd: string): void {
  const scoped = (harness.agent.agent as {
    scopedTools?: { declare(definition: ToolDefinition): () => void }
  }).scopedTools
  const definition: ToolDefinition = {
    name: 'needs_approval',
    description: 'Fixture tool: ask the approval service and return its decision; performs no real action.',
    parameters: { type: 'object', additionalProperties: false },
    execute: async () => {
      const allowed = await harness.ctx.approval.decide({ kind: 'command', command: 'fixture-command', cwd })
      return allowed ? { content: 'approved' } : { content: 'denied', isError: true }
    },
  }
  if (scoped !== undefined) scoped.declare(definition)
  else harness.ctx.tools.declare(definition)
}

/**
 * 等一段时间。
 * @param ms - 毫秒。
 * @returns 到点后 resolve。
 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * 轮询直到条件成立。
 * @param predicate - 条件。
 * @param label - 超时信息里的等待目标。
 * @param timeoutMs - 最长等待毫秒数。
 */
async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

/** 一个可清理的 TUI 测试夹具。 */
interface TuiFixture {
  /** 注入按键、读取帧的假终端。 */
  readonly terminal: FakeTerminal
  /** 界面退出时 resolve 退出码的 promise。 */
  readonly running: Promise<number>
  /** 用 Ctrl-C 退出并返回退出码。 */
  readonly stop: () => Promise<number>
  /** 已观测到的 dispose 次数。 */
  readonly disposeCount: () => number
  /** 删除临时目录。 */
  readonly cleanup: () => Promise<void>
}

/**
 * 起一个真实组装的界面实例。
 * @param options - 脚本化回复、是否声明审批工具、是否 `--yes`。
 * @returns 测试夹具。
 */
async function startTui(options: {
  readonly replies: readonly ScriptedReply[]
  readonly withTool?: boolean
  readonly yes?: boolean
}): Promise<TuiFixture> {
  const home = await mkdtemp(join(tmpdir(), 'harness-tui-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'harness-tui-cwd-'))
  const terminal = new FakeTerminal({ cols: 120, rows: 40 })
  let disposes = 0
  const running = runTui({
    terminal,
    cwd,
    provider: 'deepseek',
    model: 'deepseek-chat',
    mode: 'default',
    yes: options.yes === true,
    color: false,
    createHarness: async (approve) => {
      const actual = await createHarness({
        profile: TEST_PROFILE,
        home,
        cwd,
        llmFactory: scriptedProvider(options.replies),
        approve,
      })
      if (options.withTool === true) declareApprovalTool(actual, cwd)
      return {
        ...actual,
        dispose: async (): Promise<void> => {
          disposes += 1
          await actual.dispose()
        },
      }
    },
  })
  const stop = async (): Promise<number> => {
    // 忙的时候第一次 Ctrl-C 只取消轮次，需要再按一次才退出。
    for (let attempt = 0; attempt < 6; attempt += 1) {
      terminal.press({ name: 'ctrl-c' })
      const settled = await Promise.race([running, delay(250).then(() => undefined)])
      if (settled !== undefined) return settled
    }
    throw new Error('TUI did not exit after repeated Ctrl-C')
  }
  return {
    terminal,
    running,
    stop,
    disposeCount: () => disposes,
    cleanup: async () => {
      await rm(home, { recursive: true, force: true })
      await rm(cwd, { recursive: true, force: true })
    },
  }
}

test('集成：流式正文、工具卡、审批 y，退出后 dispose 一次且恢复终端', async () => {
  const tui = await startTui({
    withTool: true,
    replies: [
      { chunks: ['hel', 'lo'], toolCalls: [{ callId: 'c1', name: 'needs_approval', arguments: '{}' }] },
      { chunks: ['done'] },
    ],
  })
  try {
    await waitFor(
      () => tui.terminal.enterCalls === 1 && tui.terminal.text().includes('no messages yet'),
      'the first frame',
    )

    tui.terminal.type('hi\r')
    await waitFor(() => tui.terminal.text().includes('approve? fixture-command'), 'the approval prompt')
    assert.match(tui.terminal.text(), /assistant: hello/)
    assert.match(tui.terminal.text(), /\[tool\] needs_approval  running/)
    assert.match(tui.terminal.text(), /\[y\/N\]/)

    tui.terminal.type('y')
    await waitFor(
      () => tui.terminal.lastFrame().includes('assistant: done') && tui.terminal.lastFrame().includes('ready'),
      'the final frame',
    )
    assert.match(tui.terminal.text(), /approved/)
    assert.match(tui.terminal.text(), /\[tool\] needs_approval  ok/)

    const code = await tui.stop()
    assert.equal(code, 0)
  } finally {
    await tui.cleanup()
  }
  assert.equal(tui.terminal.enterCalls, 1)
  assert.equal(tui.terminal.exitCalls, 1)
  assert.equal(tui.disposeCount(), 1)
})

test('集成：审批 n 把工具标成错误，并继续到下一轮回复', async () => {
  const tui = await startTui({
    withTool: true,
    replies: [
      { chunks: ['try'], toolCalls: [{ callId: 'c1', name: 'needs_approval', arguments: '{}' }] },
      { chunks: ['denied-final'] },
    ],
  })
  try {
    await waitFor(() => tui.terminal.text().includes('no messages yet'), 'the first frame')
    tui.terminal.type('go\r')
    await waitFor(() => tui.terminal.text().includes('approve? fixture-command'), 'the approval prompt')

    tui.terminal.type('n')
    await waitFor(
      () => tui.terminal.lastFrame().includes('denied-final') && tui.terminal.lastFrame().includes('ready'),
      'the final frame',
    )
    assert.match(tui.terminal.text(), /\[tool\] needs_approval  error/)
    assert.match(tui.terminal.text(), /\| denied/)

    const code = await tui.stop()
    assert.equal(code, 0)
  } finally {
    await tui.cleanup()
  }
  assert.equal(tui.terminal.exitCalls, 1)
  assert.equal(tui.disposeCount(), 1)
})

test('集成：--yes 不显示审批行，直接放行', async () => {
  const tui = await startTui({
    withTool: true,
    yes: true,
    replies: [
      { chunks: ['go'], toolCalls: [{ callId: 'c1', name: 'needs_approval', arguments: '{}' }] },
      { chunks: ['auto-approved'] },
    ],
  })
  try {
    await waitFor(() => tui.terminal.text().includes('no messages yet'), 'the first frame')
    tui.terminal.type('x\r')
    await waitFor(
      () => tui.terminal.lastFrame().includes('auto-approved') && tui.terminal.lastFrame().includes('ready'),
      'the final frame',
    )
    assert.doesNotMatch(tui.terminal.text(), /approve\?/)
    assert.match(tui.terminal.text(), /approved/)

    const code = await tui.stop()
    assert.equal(code, 0)
  } finally {
    await tui.cleanup()
  }
  assert.equal(tui.terminal.exitCalls, 1)
  assert.equal(tui.disposeCount(), 1)
})

test('集成：同一批两个工具并行请求审批时按顺序排队应答', async () => {  const tui = await startTui({
    withTool: true,
    replies: [
      {
        toolCalls: [
          { callId: 'c1', name: 'needs_approval', arguments: '{}' },
          { callId: 'c2', name: 'needs_approval', arguments: '{}' },
        ],
      },
      { chunks: ['both-approved'] },
    ],
  })
  try {
    await waitFor(() => tui.terminal.text().includes('no messages yet'), 'the first frame')
    tui.terminal.type('go\r')
    await waitFor(() => tui.terminal.text().includes('approve? fixture-command'), 'the first approval')

    tui.terminal.type('y')
    // 第一个应答后，排队的第二个请求接手审批行。
    await waitFor(
      () => tui.terminal.lastFrame().includes('approve? fixture-command'),
      'the second approval',
    )
    tui.terminal.type('y')
    await waitFor(
      () => tui.terminal.lastFrame().includes('both-approved') && tui.terminal.lastFrame().includes('ready'),
      'the final frame',
    )
    assert.match(tui.terminal.text(), /\[tool\] needs_approval  ok/)
    assert.match(tui.terminal.text(), /approved/)

    const code = await tui.stop()
    assert.equal(code, 0)
  } finally {
    await tui.cleanup()
  }
  assert.equal(tui.terminal.exitCalls, 1)
  assert.equal(tui.disposeCount(), 1)
})

test('集成：组装期间收到退出信号时不进全屏，仍 dispose 一次', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-tui-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'harness-tui-cwd-'))
  const terminal = new FakeTerminal({ cols: 100, rows: 30 })
  let disposes = 0
  try {
    const code = await runTui({
      terminal,
      cwd,
      provider: 'deepseek',
      model: 'deepseek-chat',
      mode: 'default',
      yes: false,
      color: false,
      createHarness: async (approve) => {
        const actual = await createHarness({
          profile: TEST_PROFILE,
          home,
          cwd,
          llmFactory: scriptedProvider([]),
          approve,
        })
        // 组装还没返回就收到终止信号：界面不能进全屏，也不能挂着等按键。
        process.emit('SIGTERM')
        return {
          ...actual,
          dispose: async (): Promise<void> => {
            disposes += 1
            await actual.dispose()
          },
        }
      },
    })
    assert.equal(code, 0)
  } finally {
    await rm(home, { recursive: true, force: true })
    await rm(cwd, { recursive: true, force: true })
  }
  assert.equal(terminal.enterCalls, 0)
  assert.equal(terminal.exitCalls, 0)
  assert.deepEqual(terminal.written, [])
  assert.equal(disposes, 1)
})
