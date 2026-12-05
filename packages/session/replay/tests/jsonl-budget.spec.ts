/**
 * JSONL 预算回归：固定 10 步工具轮的 snapshot 字节上限 + 20 轮长会话的
 * snapshot 占 JSONL 总字节比例上限。
 *
 * 用真实 `session-persistence-jsonl` 落盘，直接量文件行字节，而不是量内存对象，
 * 这样“每步复制整段历史”的回潮会在两个数上同时暴露。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import RecordStore from '@new-harness/record'
import type { RecordId } from '@new-harness/record'
import LlmRegistry from '@new-harness/llm'
import type { ChatRequest, LlmMessage, StreamEvent } from '@new-harness/llm'
import ContextRegistry from '@new-harness/context'
import ToolRegistry from '@new-harness/tools'
import { AgentLoop } from '@new-harness/loop'
import type { LoopBinding } from '@new-harness/loop'
import { REACT_MODE } from '@new-harness/mode'
import SessionPersistence from '@new-harness/session-persistence-jsonl'

/** 测试里唯一的 provider 身份。 */
const ROUTE = { provider: 'stub', model: 'stub-1' } as const

/** 10 步工具轮的 snapshot 总字节硬上限（与 loop 测试 42 同值）。 */
const TEN_STEP_SNAPSHOT_BUDGET = 4 * 1024

/** 长会话里 snapshot 占 JSONL 总字节的比例上限。 */
const LONG_SESSION_SNAPSHOT_RATIO = 0.3

/** boot 后的观察面。 */
interface Booted {
  readonly ctx: Context
  readonly home: string
  readonly sessionId: string
  readonly recordId: RecordId
  readonly persistence: SessionPersistence
}

/** 启动真实 loop + JSONL 持久化；provider 由调用方注册。 */
async function boot(): Promise<Booted> {
  const home = await mkdtemp(join(tmpdir(), 'harness-jsonl-budget-'))
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  await ctx.use(RecordStore)
  await ctx.use(LlmRegistry)
  await ctx.use(ContextRegistry)
  await ctx.use(ToolRegistry)
  await ctx.use(AgentLoop)
  const persistence = new SessionPersistence(ctx, { home })
  const opened = await persistence.open()
  return { ctx, home, sessionId: opened.sessionId, recordId: opened.record.id, persistence }
}

/**
 * 注册一个按队列吐事件的 provider。
 * @param ctx - context。
 * @param scripts - 每次调用的脚本。
 */
function installLlm(ctx: Context, scripts: StreamEvent[][]): void {
  const queue = [...scripts]
  ctx.llm.register(ROUTE.provider, () => ({
    async *stream(_request: ChatRequest): AsyncGenerator<StreamEvent> {
      for (const event of queue.shift() ?? [{ type: 'text-delta', text: 'fallback' }, { type: 'done', finishReason: 'stop' }]) {
        yield event
      }
    },
  }))
}

/** 一个工具 step 的脚本：调用 `read` 后结束。 */
function toolStep(callId: string): StreamEvent[] {
  return [
    { type: 'tool-call', callId, name: 'read', arguments: '{}' },
    { type: 'done', finishReason: 'tool-calls' },
  ]
}

/** 一次文本回复的脚本。 */
function say(text: string): StreamEvent[] {
  return [{ type: 'text-delta', text }, { type: 'done', finishReason: 'stop' }]
}

/**
 * 量 JSONL 文件：总字节与 request/snapshot 行字节。
 * @param home - harness home。
 * @param sessionId - 会话 id。
 * @returns 两个字节数与行数。
 */
async function measure(home: string, sessionId: string): Promise<{ total: number; snapshot: number; snapshotLines: number; lines: number }> {
  const text = await readFile(join(home, 'sessions', `${sessionId}.jsonl`), 'utf8')
  const lines = text.split('\n').filter((line) => line.length > 0)
  let snapshot = 0
  let snapshotLines = 0
  for (const line of lines) {
    if (line.includes('"request/snapshot"')) {
      snapshot += Buffer.byteLength(line, 'utf8') + 1
      snapshotLines += 1
    }
  }
  return { total: Buffer.byteLength(text, 'utf8'), snapshot, snapshotLines, lines: lines.length }
}

test('10 步工具轮：request/snapshot 总字节 <= 4096', async () => {
  const app = await boot()
  try {
    app.ctx.tools.declare({
      name: 'read',
      description: 'read a file',
      parameters: { type: 'object' },
      execute() {
        return { content: 'ok' }
      },
    })
    const scripts: StreamEvent[][] = Array.from({ length: 9 }, (_, index) => toolStep(`c${index}`))
    scripts.push(say('完成'))
    installLlm(app.ctx, scripts)
    const binding: LoopBinding = {
      record: app.recordId,
      route: { provider: ROUTE.provider, model: ROUTE.model },
      mode: REACT_MODE,
      maxSteps: 10,
      // 默认配置的压缩器在预算内原样返回入参；用同一契约模拟。
      compact: (messages: readonly LlmMessage[]) => messages,
    }
    const handle = await app.ctx.agents.create({ driver: binding })
    try {
      handle.send({ content: '跑十步' })
      await handle.whenIdle()
    } finally {
      await handle.dispose()
    }
    await app.persistence.flush()

    const measured = await measure(app.home, app.sessionId)
    assert.equal(measured.snapshotLines, 10, '每步一条 request/snapshot')
    assert.ok(
      measured.snapshot <= TEN_STEP_SNAPSHOT_BUDGET,
      `request/snapshot JSONL bytes ${measured.snapshot} exceeds ${TEN_STEP_SNAPSHOT_BUDGET}`,
    )
  } finally {
    await app.ctx.fiber.dispose()
    await rm(app.home, { recursive: true, force: true })
  }
})

test('20 轮长会话：snapshot 占 JSONL 总字节 < 30%', async () => {
  const app = await boot()
  try {
    app.ctx.tools.declare({
      name: 'read',
      description: 'read a file',
      parameters: { type: 'object' },
      execute() {
        return { content: 'ok' }
      },
    })
    const scripts: StreamEvent[][] = []
    for (let turn = 0; turn < 20; turn += 1) {
      scripts.push(toolStep(`c-${turn}`))
      scripts.push(say(`第 ${turn} 轮完成`))
    }
    installLlm(app.ctx, scripts)
    const binding: LoopBinding = {
      record: app.recordId,
      route: { provider: ROUTE.provider, model: ROUTE.model },
      mode: REACT_MODE,
      compact: (messages: readonly LlmMessage[]) => messages,
    }
    const handle = await app.ctx.agents.create({ driver: binding })
    try {
      for (let turn = 0; turn < 20; turn += 1) {
        handle.send({ content: `第 ${turn} 轮 `.repeat(8) })
        await handle.whenIdle()
      }
    } finally {
      await handle.dispose()
    }
    await app.persistence.flush()

    const measured = await measure(app.home, app.sessionId)
    assert.equal(measured.snapshotLines, 40, '20 轮 × 2 步 = 40 条 request/snapshot')
    assert.ok(measured.total > 0)
    const ratio = measured.snapshot / measured.total
    assert.ok(
      ratio < LONG_SESSION_SNAPSHOT_RATIO,
      `snapshot ratio ${(ratio * 100).toFixed(1)}% >= ${LONG_SESSION_SNAPSHOT_RATIO * 100}% (snapshot=${measured.snapshot}, total=${measured.total})`,
    )
  } finally {
    await app.ctx.fiber.dispose()
    await rm(app.home, { recursive: true, force: true })
  }
})
