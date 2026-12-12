/**
 * Service 契约：手动空闲门、互斥、写前再验、修剪后跳过摘要、失败事件与 flush。
 *
 * 历史折叠与消息渲染用测试内的最小实现（与 record/loop 的实现同形），Service
 * 的输入接口就是 `CompactionDeps`；这里验证 Service 自己的行为，不复制 core 的
 * 折叠契约。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { LlmError } from '@new-harness/llm'
import { estimateMessagesTokens, estimateTextTokens } from '@new-harness/llm-token-meter'
import { RecordStore } from '@new-harness/record'
import type { CallId, Message, RecordId, RecordEvent } from '@new-harness/record'
import type { LlmMessage } from '@new-harness/llm'
import { Compaction, CompactionError } from '../src/index.ts'
import type { CompactionConfig, CompactionDeps, MessageEntry } from '../src/index.ts'

const cid = (raw: string): CallId => raw as unknown as CallId
const ROUTE = { provider: 'p', model: 'm' }

/** 测试内的最小折叠：内置三种消息事件 + 替换事件。 */
function fold(events: readonly RecordEvent[]): readonly MessageEntry[] {
  const replacements = new Map<number, { readonly endSeq: number; readonly message: Message }>()
  for (const event of events) {
    if (event.type !== 'compaction/prune' && event.type !== 'compaction/checkpoint') continue
    const data = event.data as { readonly replace: { readonly startSeq: number; readonly endSeq: number; readonly message: Message } }
    replacements.set(data.replace.startSeq, { endSeq: data.replace.endSeq, message: data.replace.message })
  }
  const entries: MessageEntry[] = []
  let index = 0
  while (index < events.length) {
    const replacement = replacements.get(index)
    if (replacement !== undefined) {
      entries.push({ seq: index, message: replacement.message })
      index = replacement.endSeq + 1
      continue
    }
    const message = builtinMessage(events[index]!)
    if (message !== undefined) entries.push({ seq: index, message })
    index += 1
  }
  return entries
}

/** 内置事件的投影。 */
function builtinMessage(event: RecordEvent): Message | undefined {
  if (event.type === 'user/message') {
    const data = event.data as { readonly content: string }
    return { role: 'user', content: data.content }
  }
  if (event.type === 'assistant/message') {
    const data = event.data as {
      readonly content: string
      readonly toolCalls?: readonly { readonly callId: CallId; readonly name: string; readonly arguments: string }[]
    }
    return {
      role: 'assistant',
      content: data.content,
      ...(data.toolCalls === undefined ? {} : { toolCalls: data.toolCalls }),
    }
  }
  if (event.type === 'tool/result') {
    const data = event.data as { readonly callId: CallId; readonly content: string; readonly isError?: boolean }
    return {
      role: 'tool',
      callId: data.callId,
      content: data.content,
      ...(data.isError === true ? { isError: true } : {}),
    }
  }
  return undefined
}

/** 把 record 消息渲染成 llm 消息。 */
function render(message: Message): LlmMessage {
  if (message.role === 'tool') {
    return { role: 'tool', content: message.content, toolCallId: String(message.callId) }
  }
  if (message.role === 'assistant') {
    return {
      role: 'assistant',
      content: message.content,
      ...(message.toolCalls === undefined
        ? {}
        : {
          toolCalls: message.toolCalls.map((call) => ({
            callId: String(call.callId),
            name: call.name,
            arguments: call.arguments,
          })),
        }),
    }
  }
  return { role: 'user', content: message.content }
}

const DEPS: CompactionDeps = { deriveEntries: fold, renderMessage: render }

/** 默认测试配置：5000 预算、保留 100、摘要输出 64。 */
const TEST_CONFIG: CompactionConfig = {
  historyBudgetTokens: 5_000,
  retainTokens: 100,
  summary: { maxTokens: 64 },
}

/**
 * 脚本化摘要：从请求历史里收集 `FILE:` / `TODO:` / `ERROR:` 开头的行。
 *
 * 用来给连续压缩的结构化断言提供确定性的“模型”：只验证检查点吸收后关键
 * 事实仍在，不评估摘要质量。
 * @param request - 摘要请求。
 * @returns 汇总后的检查点正文。
 */
function scriptedFacts(request: unknown): string {
  const messages = (request as { messages: readonly { content: unknown }[] }).messages
  const facts = new Set<string>()
  for (const message of messages) {
    if (typeof message.content !== 'string') continue
    for (const line of message.content.split('\n')) {
      const trimmed = line.trim()
      if (/^(FILE|TODO|ERROR):/.test(trimmed)) facts.add(trimmed)
    }
  }
  return facts.size === 0 ? '摘要正文' : [...facts].join('\n')
}

/** fake llm 的行为选项。 */
interface FakeLlmOptions {
  /** 摘要返回文本。 */
  readonly summaryText?: string
  /** 按请求生成摘要文本；优先于 `summaryText`。 */
  readonly reply?: (request: unknown) => string
  /** `call()` 抛出的错误。 */
  readonly error?: Error
  /** `call()` 期间执行的副作用（用于竞态）。 */
  readonly duringCall?: () => void
  /** 卡住 `call()` 的闸门。 */
  readonly gate?: Promise<void>
  /** `prepareCall()` 声明的窗口。 */
  readonly modelWindow?: number
  /** attempt 报告里的实际 provider；缺省用请求路由。 */
  readonly attemptProvider?: string
  /** attempt 报告里的实际 model；缺省用请求路由。 */
  readonly attemptModel?: string
}

/** 记录调用的 fake llm。 */
function fakeLlm(options: FakeLlmOptions = {}) {
  const calls: unknown[] = []
  return {
    calls,
    async prepareCall(route: { provider: string; model: string }) {
      return {
        route,
        ...(options.modelWindow === undefined
          ? {}
          : { model: { id: route.model, contextWindow: options.modelWindow } }),
      }
    },
    async call(
      request: unknown,
      callOptions?: { onAttempt?: (report: {
        attempt: number
        provider: string
        model: string
        outcome: 'completed'
        usage: { inputTokens: number; outputTokens: number }
      }) => void },
    ) {
      calls.push(request)
      options.duringCall?.()
      if (options.gate !== undefined) await options.gate
      if (options.error !== undefined) throw options.error
      const route = (request as { route: { provider: string; model: string } }).route
      const usage = { inputTokens: 10, outputTokens: 5 }
      callOptions?.onAttempt?.({
        attempt: 1,
        provider: options.attemptProvider ?? route.provider,
        model: options.attemptModel ?? route.model,
        outcome: 'completed',
        usage,
      })
      return {
        text: options.reply !== undefined
          ? options.reply(request)
          : options.summaryText ?? '摘要正文',
        toolCalls: [],
        finishReason: 'stop',
        usage,
      }
    },
  }
}

/** 启动 context、record 与 service。 */
async function setup(options: {
  readonly config?: CompactionConfig
  readonly llm?: ReturnType<typeof fakeLlm>
  readonly flush?: () => Promise<void>
} = {}) {
  const ctx = new Context()
  await ctx.use(RecordStore)
  const llm = options.llm ?? fakeLlm()
  ctx.provide('llm', llm as never)
  if (options.flush !== undefined) {
    ctx.provide('sessionPersistence', { flush: options.flush } as never)
  }
  const config = options.config ?? TEST_CONFIG
  const service = new Compaction(ctx, config, DEPS)
  const record = ctx.records.create({ kind: 'memory' }, 'compaction-test' as RecordId)
  return { ctx, llm, service, record }
}

/** 写入一轮已闭合、超过预算的历史。 */
async function seedLongTurn(record: ReturnType<Context['records']['create']>): Promise<void> {
  await record.append('turn/start', { input: 'go' })
  await record.append('step/start', { index: 1 })
  await record.append('user/message', { content: 'u'.repeat(12_000) })
  await record.append('assistant/message', { content: 'a'.repeat(12_000) })
  await record.append('user/message', { content: 'tail' })
  await record.append('turn/end', { steps: 1, outcome: 'completed' })
}

test('手动压缩成功：写检查点、跨度从 0 开始、尾部仍是真实消息', async () => {
  let flushed = 0
  const { service, record, llm } = await setup({ flush: async () => { flushed += 1 } })
  await seedLongTurn(record)

  const outcome = await service.compactNow(record, { route: ROUTE })
  assert.equal(outcome.outcome, 'applied')
  if (outcome.outcome !== 'applied') return
  assert.equal(outcome.pruned, 0)
  assert.equal(llm.calls.length, 1)
  assert.equal(flushed, 1)

  const events = record.events()
  const checkpoint = events.at(-1)!
  assert.equal(checkpoint.type, 'compaction/checkpoint')
  const data = checkpoint.data as {
    replace: { startSeq: number; endSeq: number; message: Message }
    trigger: string
    turn: number
    step: number
    provider: string
    model: string
    usage?: { inputTokens: number; outputTokens: number }
  }
  assert.equal(data.replace.startSeq, 0)
  assert.equal(data.replace.endSeq, 2)
  assert.equal(data.trigger, 'manual')
  assert.equal(data.turn, 1)
  assert.equal(data.step, 1)
  assert.equal(data.provider, 'p')
  assert.equal(data.model, 'm')
  assert.deepEqual(data.usage, { inputTokens: 10, outputTokens: 5 })
  assert.ok(data.replace.endSeq < checkpoint.seq)
  const entries = fold(events)
  assert.equal(entries.length, 3)
  assert.equal(entries.at(-1)?.message.role, 'user')
  assert.equal(entries.at(-1)?.message.content, 'tail')
  assert.equal(outcome.checkpointSeq, checkpoint.seq)
})

test('manual 不看阈值：历史低于阈值也 applied', async () => {
  const { service, record, llm } = await setup({
    config: {
      historyBudgetTokens: 1_000_000,
      retainTokens: 100,
      summary: { maxTokens: 64, contextWindow: 20_000 },
    },
  })
  await seedLongTurn(record)

  const outcome = await service.compactNow(record, { route: ROUTE })
  assert.equal(outcome.outcome, 'applied')
  assert.equal(llm.calls.length, 1)
  assert.equal(record.events().some((event) => event.type === 'compaction/checkpoint'), true)
})

test('manual 没有可压跨度：nothing-to-compact，不调模型', async () => {
  const { service, record, llm } = await setup()
  await record.append('user/message', { content: 'only one message' })

  const outcome = await service.compactNow(record, { route: ROUTE })
  assert.deepEqual(outcome, { outcome: 'nothing', reason: 'nothing-to-compact' })
  assert.equal(llm.calls.length, 0)
  assert.equal(record.events().some((event) => event.type.startsWith('compaction/')), false)
})

test('C20 自动压力触发写检查点，派生历史价下降', async () => {
  const { service, record, llm } = await setup()
  await seedLongTurn(record)
  const priceOf = (): number => estimateMessagesTokens(
    fold(record.events()).map((entry) => render(entry.message)),
  ).total
  const before = priceOf()

  const outcome = await service.compact(record, { trigger: 'pressure', route: ROUTE })
  assert.equal(outcome.outcome, 'applied')
  if (outcome.outcome !== 'applied') return
  assert.equal(llm.calls.length, 1)
  const checkpoint = record.events().find((event) => event.type === 'compaction/checkpoint')
  assert.equal((checkpoint?.data as { trigger?: string } | undefined)?.trigger, 'pressure')
  assert.ok(priceOf() < before)
})

test('C34 当前轮较早部分可压：跨度覆盖当前轮，尾部仍是真实消息', async () => {
  const { service, record } = await setup()
  await record.append('turn/start', { input: 'current' })
  await record.append('step/start', { index: 1 })
  await record.append('user/message', { content: 'u'.repeat(12_000) })
  await record.append('assistant/message', { content: 'a'.repeat(12_000) })
  await record.append('user/message', { content: 'tail-current' })

  const outcome = await service.compact(record, { trigger: 'pressure', route: ROUTE })
  assert.equal(outcome.outcome, 'applied')
  if (outcome.outcome !== 'applied') return
  const checkpoint = record.events().at(-1)!
  const data = checkpoint.data as { replace: { startSeq: number; endSeq: number } }
  assert.equal(data.replace.startSeq, 0)
  assert.ok(data.replace.endSeq < checkpoint.seq)
  const entries = fold(record.events())
  assert.equal(entries.at(-1)?.message.content, 'tail-current')
  assert.ok(entries.length >= 2)
})

test('C35 resume：已压区间不重算，派生视图不变', async () => {
  const first = await setup()
  await seedLongTurn(first.record)
  const applied = await first.service.compact(first.record, { trigger: 'pressure', route: ROUTE })
  assert.equal(applied.outcome, 'applied')
  const events = first.record.events()
  const view = fold(events)

  const ctx = new Context()
  await ctx.use(RecordStore)
  const llm = fakeLlm()
  ctx.provide('llm', llm as never)
  const service = new Compaction(ctx, TEST_CONFIG, DEPS)
  const resumed = ctx.records.restore('resumed' as RecordId, events, { kind: 'memory' })

  const outcome = await service.compact(resumed, { trigger: 'pressure', route: ROUTE })
  assert.deepEqual(outcome, { outcome: 'nothing', reason: 'below-threshold' })
  assert.equal(llm.calls.length, 0)
  assert.deepEqual(fold(resumed.events()), view)
})

test('C26 子 agent 形态：单 prompt + 多步工具历史可压，末条不是检查点', async () => {
  const { service, record } = await setup({
    config: { historyBudgetTokens: 5_000, retainTokens: 1, pruneTokens: 0, summary: { maxTokens: 64 } },
  })
  await record.append('user/message', { content: 'subagent task prompt'.repeat(300) })
  await record.append('request/snapshot', {
    step: 1,
    hash: 'tools-known',
    snapshot: { system: 's', injected: [], tools: [], context: { sections: [], variables: {} } },
  } as never)
  await record.append('assistant/message', {
    content: '',
    toolCalls: [{ callId: cid('c1'), name: 'read', arguments: '{}' }],
  })
  await record.append('tool/result', { callId: cid('c1'), content: 'r'.repeat(16_000) })
  await record.append('assistant/message', { content: 'final answer' })

  const outcome = await service.compact(record, { trigger: 'pressure', route: ROUTE })
  assert.equal(outcome.outcome, 'applied', JSON.stringify(outcome))
  const entries = fold(record.events())
  const last = entries.at(-1)!
  assert.equal(last.message.role, 'assistant')
  assert.equal(last.message.content, 'final answer')
  assert.equal(entries[0]?.seq, 0)
  assert.equal(entries[0]?.message.role, 'user')
})

test('checkpoint 记录摘要实际落到的 provider/model（fallback 后）', async () => {
  const { service, record } = await setup({
    llm: fakeLlm({ attemptProvider: 'fallback-p', attemptModel: 'fallback-m' }),
  })
  await seedLongTurn(record)

  const outcome = await service.compactNow(record, { route: ROUTE })
  assert.equal(outcome.outcome, 'applied')
  const checkpoint = record.events().find((event) => event.type === 'compaction/checkpoint')!
  const data = checkpoint.data as { provider: string; model: string; usage?: unknown }
  assert.equal(data.provider, 'fallback-p')
  assert.equal(data.model, 'fallback-m')
  assert.deepEqual(data.usage, { inputTokens: 10, outputTokens: 5 })
})

test('C17 轮次进行中手动压缩 → busy，日志无压缩事件', async () => {
  const { service, record, llm } = await setup()
  await record.append('turn/start', { input: 'go' })
  await record.append('step/start', { index: 1 })
  await record.append('user/message', { content: 'u'.repeat(12_000) })

  const outcome = await service.compactNow(record, { route: ROUTE })
  assert.deepEqual(outcome, { outcome: 'busy', reason: 'turn-open' })
  assert.equal(llm.calls.length, 0)
  assert.equal(record.events().some((event) => event.type.startsWith('compaction/')), false)
})

test('C17 两个手动调用并发：第二个 busy', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const { service, record, llm } = await setup({ llm: fakeLlm({ gate }) })
  await seedLongTurn(record)

  const first = service.compactNow(record, { route: ROUTE })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(llm.calls.length, 1)
  const second = await service.compactNow(record, { route: ROUTE })
  assert.deepEqual(second, { outcome: 'busy', reason: 'compacting' })
  release()
  const applied = await first
  assert.equal(applied.outcome, 'applied')
})

test('C30 摘要 await 期间出现新轮：写前再验失败 → busy，无检查点', async () => {
  const { service, record, llm } = await setup({
    llm: fakeLlm({ duringCall: async () => { await record.append('turn/start', { input: 'late' }) } }),
  })
  await seedLongTurn(record)

  const outcome = await service.compactNow(record, { route: ROUTE })
  assert.deepEqual(outcome, { outcome: 'busy', reason: 'turn-open' })
  assert.equal(llm.calls.length, 1)
  assert.equal(record.events().some((event) => event.type === 'compaction/checkpoint'), false)
})

test('C43 检查点已 append 但 flush 失败 → FLUSH_FAILED，不返回 applied', async () => {
  const { service, record } = await setup({
    flush: async () => { throw new Error('disk full') },
  })
  await seedLongTurn(record)

  await assert.rejects(
    service.compactNow(record, { route: ROUTE }),
    (error: unknown) => {
      assert.ok(error instanceof CompactionError)
      assert.equal(error.code, 'FLUSH_FAILED')
      return true
    },
  )
  assert.equal(record.events().some((event) => event.type === 'compaction/checkpoint'), true)
})

test('C38 无容量时手动压缩抛 NO_CAPACITY 并写失败事件', async () => {
  const { service, record } = await setup({
    config: {},
    llm: fakeLlm({ modelWindow: undefined }),
  })
  await seedLongTurn(record)

  await assert.rejects(
    service.compactNow(record, { route: ROUTE }),
    (error: unknown) => {
      assert.ok(error instanceof CompactionError)
      assert.equal(error.code, 'NO_CAPACITY')
      return true
    },
  )
  const failed = record.events().filter((event) => event.type === 'compaction/failed')
  assert.equal(failed.length, 1)
  assert.equal((failed[0]!.data as { reason: string }).reason, 'NO_CAPACITY')
})

test('C38 无容量时压力触发不主动压缩、不写事件', async () => {
  const { service, record, llm } = await setup({ config: {}, llm: fakeLlm() })
  await seedLongTurn(record)

  const outcome = await service.compact(record, {
    trigger: 'pressure',
    route: { provider: 'p', model: 'm' },
  })
  assert.deepEqual(outcome, { outcome: 'nothing', reason: 'no-capacity' })
  assert.equal(llm.calls.length, 0)
  assert.equal(record.events().some((event) => event.type.startsWith('compaction/')), false)
})

test('C14 摘要失败：自动路径记事件并继续，手动路径抛', async () => {
  const error = new LlmError('LLM_PROVIDER_FAILED', 'boom', {
    code: 'CONTEXT_WINDOW',
    message: 'provider raw 400',
  })
  const { service, record } = await setup({ llm: fakeLlm({ error }) })
  await seedLongTurn(record)

  const outcome = await service.compact(record, {
    trigger: 'pressure',
    route: { provider: 'p', model: 'm' },
  })
  assert.deepEqual(outcome, { outcome: 'nothing', reason: 'SUMMARY_FAILED' })
  const failed = record.events().find((event) => event.type === 'compaction/failed')
  assert.ok(failed !== undefined)
  assert.equal((failed.data as { error?: string }).error, 'provider raw 400')

  const manual = await setup({ llm: fakeLlm({ error }) })
  await seedLongTurn(manual.record)
  await assert.rejects(
    manual.service.compactNow(manual.record, { route: ROUTE }),
    (error: unknown) => {
      assert.ok(error instanceof CompactionError)
      assert.equal(error.code, 'SUMMARY_FAILED')
      return true
    },
  )
})

test('C18 摘要失败后同一 turn 不再自动压缩；新 turn 恢复', async () => {
  const error = new LlmError('LLM_PROVIDER_FAILED', 'boom', {
    code: 'PROVIDER_ERROR',
    message: 'provider raw',
  })
  const { service, record, llm } = await setup({ llm: fakeLlm({ error }) })
  await seedLongTurn(record)

  const first = await service.compact(record, { trigger: 'pressure', route: ROUTE })
  assert.deepEqual(first, { outcome: 'nothing', reason: 'SUMMARY_FAILED' })
  assert.equal(llm.calls.length, 1)

  const sameTurn = await service.compact(record, { trigger: 'pressure', route: ROUTE })
  assert.deepEqual(sameTurn, { outcome: 'nothing', reason: 'suppressed' })
  assert.equal(llm.calls.length, 1)

  await record.append('turn/start', { input: 'next' })
  await record.append('turn/end', { steps: 1, outcome: 'completed' })
  const nextTurn = await service.compact(record, { trigger: 'pressure', route: ROUTE })
  assert.deepEqual(nextTurn, { outcome: 'nothing', reason: 'SUMMARY_FAILED' })
  assert.equal(llm.calls.length, 2)
})

test('C9/C10 修剪后压力回落：只写 prune，不调模型', async () => {
  const { service, record, llm } = await setup({
    config: { historyBudgetTokens: 1_200, retainTokens: 100, pruneTokens: 100, summary: { maxTokens: 64 } },
  })
  await record.append('turn/start', { input: 'go' })
  await record.append('step/start', { index: 1 })
  await record.append('user/message', { content: 'u'.repeat(4_000) })
  await record.append('assistant/message', {
    content: '',
    toolCalls: [{ callId: cid('c1'), name: 'read', arguments: '{}' }],
  })
  await record.append('tool/result', { callId: cid('c1'), content: 'r'.repeat(2_000) })

  const outcome = await service.compact(record, {
    trigger: 'pressure',
    route: { provider: 'p', model: 'm' },
  })
  assert.equal(outcome.outcome, 'nothing')
  if (outcome.outcome !== 'nothing') return
  assert.equal(outcome.reason, 'pruned-enough')
  assert.equal(outcome.pruned, 1)
  assert.equal(llm.calls.length, 0)
  const pruned = fold(record.events()).find((entry) => entry.message.role === 'tool')
  assert.ok(pruned !== undefined)
  if (pruned.message.role !== 'tool') return
  assert.ok(pruned.message.content.length < 2_000)
})

test('C45 大注入/大固定开销：本步跳过主动压缩，不抛配置错误、不写事件', async () => {
  const { service, record, llm } = await setup()
  await record.append('turn/start', { input: 'go' })
  await record.append('step/start', { index: 1 })
  await record.append('user/message', { content: 'u'.repeat(12_000) })
  await record.append('request/header', {
    step: 1,
    provider: 'p',
    model: 'm',
    estimatedInputTokens: 9_000,
    estimate: { text: 9_000, files: 0, tools: 0, images: 0, unknownImages: 0, total: 9_000 },
  })

  const outcome = await service.compact(record, {
    trigger: 'pressure',
    route: { provider: 'p', model: 'm' },
  })
  assert.deepEqual(outcome, { outcome: 'nothing', reason: 'runtime-gate' })
  assert.equal(llm.calls.length, 0)
  assert.equal(record.events().some((event) => event.type.startsWith('compaction/')), false)
})

test('C32 当前轮的 1 MiB 工具结果：修剪到 pruneTokens 内，原始事件仍在日志', async () => {
  const { service, record, llm } = await setup({
    config: { historyBudgetTokens: 2_000, retainTokens: 100, pruneTokens: 100, summary: { maxTokens: 64 } },
  })
  const big = 'x'.repeat(1_048_576)
  await record.append('turn/start', { input: 'read the file' })
  await record.append('step/start', { index: 1 })
  await record.append('user/message', { content: 'read the file' })
  await record.append('assistant/message', {
    content: '',
    toolCalls: [{ callId: cid('c1'), name: 'read_file', arguments: '{}' }],
  })
  const original = await record.append('tool/result', { callId: cid('c1'), content: big })

  const outcome = await service.compact(record, { trigger: 'pressure', route: ROUTE })
  assert.equal(outcome.outcome, 'nothing')
  if (outcome.outcome !== 'nothing') return
  assert.equal(outcome.reason, 'pruned-enough')
  assert.equal(outcome.pruned, 1)
  assert.equal(llm.calls.length, 0)

  const toolEntry = fold(record.events()).find((entry) => entry.message.role === 'tool')
  assert.ok(toolEntry !== undefined && toolEntry.message.role === 'tool')
  assert.ok((toolEntry.message as { content: string }).content.length < big.length)
  assert.ok(estimateTextTokens((toolEntry.message as { content: string }).content) <= 100)
  const kept = record.eventAt(original.seq)
  assert.equal((kept?.data as { content: string }).content.length, 1_048_576)
})

test('auto:false 关闭压力触发，只保留手动入口', async () => {
  const { service, record, llm } = await setup({
    config: { historyBudgetTokens: 5_000, auto: false },
  })
  await seedLongTurn(record)
  const outcome = await service.compact(record, {
    trigger: 'pressure',
    route: ROUTE,
  })
  assert.deepEqual(outcome, { outcome: 'nothing', reason: 'auto-disabled' })
  assert.equal(llm.calls.length, 0)
})

test('C44 跨度有工具调用但没有工具声明：SUMMARY_TOOLS_UNKNOWN，不猜 schema', async () => {
  const { service, record, llm } = await setup()
  await record.append('turn/start', { input: 'go' })
  await record.append('step/start', { index: 1 })
  await record.append('user/message', { content: 'u'.repeat(12_000) })
  await record.append('assistant/message', {
    content: '',
    toolCalls: [{ callId: cid('c1'), name: 'read', arguments: '{}' }],
  })
  await record.append('tool/result', { callId: cid('c1'), content: 'r'.repeat(12_000) })
  await record.append('assistant/message', { content: 'a'.repeat(12_000) })
  await record.append('user/message', { content: 'tail' })

  const outcome = await service.compact(record, { trigger: 'pressure', route: ROUTE })
  assert.deepEqual(outcome, { outcome: 'nothing', reason: 'SUMMARY_TOOLS_UNKNOWN' })
  assert.equal(llm.calls.length, 0)
  const failed = record.events().find((event) => event.type === 'compaction/failed')
  assert.equal((failed?.data as { reason?: string } | undefined)?.reason, 'SUMMARY_TOOLS_UNKNOWN')
})

test('C27 缩到最早安全边界仍装不下：SUMMARY_INPUT_OVER_BUDGET，不写检查点', async () => {
  const { service, record } = await setup({
    config: { historyBudgetTokens: 5_000, retainTokens: 100, summary: { maxTokens: 4_000 } },
  })
  await seedLongTurn(record)

  const outcome = await service.compact(record, { trigger: 'pressure', route: ROUTE })
  assert.deepEqual(outcome, { outcome: 'nothing', reason: 'SUMMARY_INPUT_OVER_BUDGET' })
  assert.equal(record.events().some((event) => event.type === 'compaction/checkpoint'), false)
})

test('C19 连续压缩吸收旧检查点：日志里只有一条可见检查点，摘要输入包含旧检查点', async () => {
  const { service, record, llm } = await setup({
    config: {
      historyBudgetTokens: 5_000,
      retainTokens: 100,
      summary: { maxTokens: 64, contextWindow: 20_000 },
    },
  })
  await seedLongTurn(record)
  const first = await service.compactNow(record, { route: ROUTE })
  assert.equal(first.outcome, 'applied')
  if (first.outcome !== 'applied') return

  await record.append('turn/start', { input: 'more' })
  await record.append('step/start', { index: 1 })
  await record.append('user/message', { content: 'u2'.repeat(6_000) })
  await record.append('assistant/message', { content: 'a2'.repeat(6_000) })
  await record.append('turn/end', { steps: 1, outcome: 'completed' })

  const second = await service.compactNow(record, { route: ROUTE })
  assert.equal(second.outcome, 'applied')
  if (second.outcome !== 'applied') return
  assert.ok(second.checkpointSeq > first.checkpointSeq)

  const visible = fold(record.events())
  const checkpoints = visible.filter((entry) => {
    const message = entry.message
    return message.role === 'user' && message.content.startsWith('[上下文检查点]')
  })
  assert.equal(checkpoints.length, 1)
  assert.equal(checkpoints[0]?.seq, 0)

  const requests = llm.calls as readonly { messages: readonly { content: unknown }[] }[]
  const lastRequest = requests.at(-1)!
  const sawCheckpoint = lastRequest.messages.some(
    (message) => typeof message.content === 'string' && message.content.includes('<checkpoint>'),
  )
  assert.equal(sawCheckpoint, true)
})

test('C31 连续 3 次压缩后，最终检查点仍保留文件路径、未完成项与错误串', async () => {
  const { service, record, llm } = await setup({
    config: {
      historyBudgetTokens: 5_000,
      retainTokens: 100,
      summary: { maxTokens: 64, contextWindow: 20_000 },
    },
    llm: fakeLlm({ reply: scriptedFacts }),
  })
  const facts = [
    'FILE: src/app.ts',
    'TODO: finish tests',
    'ERROR: TypeError at line 42',
  ]
  const outcomes = []
  for (const fact of facts) {
    await record.append('user/message', { content: `${fact}\n${'x'.repeat(12_000)}` })
    await record.append('assistant/message', { content: 'y'.repeat(12_000) })
    outcomes.push(await service.compact(record, { trigger: 'pressure', route: ROUTE }))
  }

  assert.deepEqual(outcomes.map((outcome) => outcome.outcome), ['applied', 'applied', 'applied'])
  assert.equal(llm.calls.length, 3)
  const checkpointEvents = record.events().filter((event) => event.type === 'compaction/checkpoint')
  assert.equal(checkpointEvents.length, 3)

  const visible = fold(record.events())
  const checkpoints = visible.filter((entry) => (
    entry.message.role === 'user' && entry.message.content.startsWith('[上下文检查点]')
  ))
  assert.equal(checkpoints.length, 1)
  const final = checkpoints[0]!.message
  assert.equal(final.role, 'user')
  if (final.role !== 'user') return
  for (const fact of facts) {
    assert.ok(final.content.includes(fact), `final checkpoint is missing "${fact}"`)
  }
})
