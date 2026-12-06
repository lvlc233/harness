/**
 * base 组装的会话预算契约：
 *
 * - `HarnessOptions.budget` 写回会话头；resume 后预算与累计用量都保留；
 * - `Harness.setBudget()` 先写会话头再改内存状态，可设置/清除；
 * - `budgetUsage` 从 record 里已记录的 usage 重建（含失败尝试）；
 * - 未设置预算时行为与旧版一致。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '../src/index.ts'
import { readSessionMeta } from '@new-harness/session-persistence-jsonl'
import type { ProviderFactory } from '@new-harness/llm'

/** 调用计数与脚本 provider 的观察面。 */
interface ScriptedProvider {
  /** 工厂；接到 createHarness。 */
  readonly factory: ProviderFactory
  /** 迄今被调用的次数。 */
  readonly calls: () => number
}

/**
 * 造一个每次固定回一段正文与 usage 的 provider。
 * @param inputTokens - 每次调用的输入 token。
 * @param outputTokens - 每次调用的输出 token。
 * @param text - 回复正文。
 * @returns provider 工厂与调用计数。
 */
function sayUsage(inputTokens: number, outputTokens: number, text = 'ok'): ScriptedProvider {
  let calls = 0
  const factory: ProviderFactory = () => ({
    async *stream() {
      calls += 1
      yield { type: 'text-delta', text }
      yield { type: 'done', finishReason: 'stop', usage: { inputTokens, outputTokens } }
    },
  })
  return { factory, calls: () => calls }
}

/**
 * 取事件负载并放宽成可读的字符串表；测试只读几个已知字段。
 * @param event - record 事件。
 * @returns 事件负载。
 */
function dataOf(event: { readonly data: unknown } | undefined): Record<string, unknown> {
  return (event?.data ?? {}) as Record<string, unknown>
}

/**
 * 摘掉 attempt 上的计时字段，并断言计时契约本身成立。
 *
 * 计时来自真实时钟，值不可预知；`durationMs` 必在且是 ≥0 的整数，`firstTokenMs`
 * 给出时同样是 ≥0 的整数。
 * @param data - `assistant/attempt` 的事件负载。
 * @returns 不含 `firstTokenMs` / `durationMs` 的副本。
 */
function attemptWithoutTiming(data: Record<string, unknown>): Record<string, unknown> {
  const rest = { ...data }
  const firstTokenMs = rest.firstTokenMs
  const durationMs = rest.durationMs
  delete rest.firstTokenMs
  delete rest.durationMs
  assert.equal(typeof durationMs, 'number', 'attempt 必须记 durationMs')
  assert.equal(Number.isInteger(durationMs), true)
  assert.ok((durationMs as number) >= 0)
  if (firstTokenMs !== undefined) {
    assert.equal(Number.isInteger(firstTokenMs), true)
    assert.ok((firstTokenMs as number) >= 0)
  }
  return rest
}

/**
 * 建一个临时 cwd 与 home。
 * @returns 两个目录。
 */
async function dirs(): Promise<{ readonly cwd: string; readonly home: string }> {
  return {
    cwd: await mkdtemp(join(tmpdir(), 'harness-budget-cwd-')),
    home: await mkdtemp(join(tmpdir(), 'harness-budget-home-')),
  }
}

test('1) 超限：该轮 failed、错误可读、不再请求；已发生 usage 计入', async () => {
  const { cwd, home } = await dirs()
  const provider = sayUsage(3, 3, 'should not be delivered')
  const harness = await createHarness({
    cwd,
    home,
    llmFactory: provider.factory,
    budget: { maxTotalTokens: 5 },
  })
  const errors: string[] = []
  harness.ctx.on('agent/error', (_agent, error) => {
    errors.push(error instanceof Error ? error.message : String(error))
  })
  try {
    assert.deepEqual(harness.budget, { maxTotalTokens: 5 })
    harness.agent.send({ content: 'first' })
    await assert.rejects(() => harness.agent.whenIdle(), /budget exceeded: total 6\/5/)
    assert.equal(provider.calls(), 1)
    // 调用本身成功：attempt 记 completed 与真实用量；超限后不写 assistant/message。
    // 计时来自真实时钟，先摘掉再比形状；正文事件在，所以 firstTokenMs 必在。
    const events = harness.record.events()
    assert.equal(events.some((event) => event.type === 'assistant/message'), false)
    const attempt = events.find((event) => event.type === 'assistant/attempt')
    assert.equal(typeof dataOf(attempt).firstTokenMs, 'number')
    assert.deepEqual(attemptWithoutTiming(dataOf(attempt)), {
      step: 1,
      attempt: 1,
      provider: 'deepseek',
      model: 'deepseek-chat',
      outcome: 'completed',
      usage: { inputTokens: 3, outputTokens: 3 },
    })
    assert.equal(
      dataOf(events.filter((event) => event.type === 'turn/end').at(-1)).outcome,
      'failed',
    )
    assert.deepEqual(harness.budgetUsage, { inputTokens: 3, outputTokens: 3, totalTokens: 6 })

    // 已经超限：下一次输入在请求前就被拒绝。
    harness.agent.send({ content: 'second' })
    await assert.rejects(() => harness.agent.whenIdle(), /budget exceeded: total 6\/5/)
    assert.equal(provider.calls(), 1)
    assert.equal(errors.filter((message) => message.includes('budget exceeded')).length, 2)
  } finally {
    await harness.dispose()
  }
})

test('2) 持久化与 resume：预算与累计都保留，resume 后仍拒绝', async () => {
  const { cwd, home } = await dirs()
  const firstProvider = sayUsage(4, 2, 'one')
  const first = await createHarness({
    cwd,
    home,
    llmFactory: firstProvider.factory,
    budget: { maxTotalTokens: 100, maxOutputTokens: 50 },
  })
  const sessionId = first.sessionId
  first.agent.send({ content: 'first' })
  await first.agent.whenIdle()
  assert.deepEqual(first.budgetUsage, { inputTokens: 4, outputTokens: 2, totalTokens: 6 })
  await first.dispose()

  // 会话头里能看到预算；resume 后从 record 重建累计。
  assert.deepEqual((await readSessionMeta(home, sessionId)).budget, {
    maxTotalTokens: 100,
    maxOutputTokens: 50,
  })
  const secondProvider = sayUsage(9, 9, 'should not run')
  const second = await createHarness({
    cwd,
    home,
    resume: true,
    llmFactory: secondProvider.factory,
  })
  try {
    assert.equal(second.sessionId, sessionId)
    assert.deepEqual(second.budget, { maxTotalTokens: 100, maxOutputTokens: 50 })
    assert.deepEqual(second.budgetUsage, { inputTokens: 4, outputTokens: 2, totalTokens: 6 })

    // 恢复后收紧预算到已经超出的水平：下一次输入不产生请求。
    await second.setBudget({ maxTotalTokens: 5 })
    second.agent.send({ content: 'second' })
    await assert.rejects(() => second.agent.whenIdle(), /budget exceeded: total 6\/5/)
    assert.equal(secondProvider.calls(), 0)
  } finally {
    await second.dispose()
  }
})

test('3) setBudget：先校验、写会话头、可清除；坏预算不改状态', async () => {
  const { cwd, home } = await dirs()
  const provider = sayUsage(1, 1)
  const harness = await createHarness({ cwd, home, llmFactory: provider.factory })
  const sessionId = harness.sessionId
  try {
    assert.equal(harness.budget, undefined)
    await assert.rejects(
      () => harness.setBudget({ maxInputTokens: 10 } as unknown as { maxTotalTokens: number }),
      /budget.maxTotalTokens is required/,
    )
    assert.equal(harness.budget, undefined)

    const applied = await harness.setBudget({ maxTotalTokens: 50, maxInputTokens: 20 })
    assert.deepEqual(applied, { maxTotalTokens: 50, maxInputTokens: 20 })
    assert.deepEqual(harness.budget, applied)
    assert.deepEqual((await readSessionMeta(home, sessionId)).budget, applied)

    assert.equal(await harness.setBudget(undefined), undefined)
    assert.equal(harness.budget, undefined)
    assert.equal((await readSessionMeta(home, sessionId)).budget, undefined)
  } finally {
    await harness.dispose()
  }
})

test('4) 未设置预算：行为不变，预算 getter 缺省、用量仍可观察', async () => {
  const { cwd, home } = await dirs()
  const provider = sayUsage(40, 50, 'hello')
  const harness = await createHarness({ cwd, home, llmFactory: provider.factory })
  try {
    assert.equal(harness.budget, undefined)
    harness.agent.send({ content: 'hi' })
    await harness.agent.whenIdle()
    assert.equal(provider.calls(), 1)
    assert.deepEqual(harness.budgetUsage, { inputTokens: 40, outputTokens: 50, totalTokens: 90 })
    assert.deepEqual(harness.record.deriveMessages(), [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ])
  } finally {
    await harness.dispose()
  }
})

test('6) 会话头里的坏预算：resume 明确报错，不静默当没预算', async () => {
  const { cwd, home } = await dirs()
  const first = await createHarness({
    cwd,
    home,
    llmFactory: sayUsage(1, 1).factory,
    budget: { maxTotalTokens: 10 },
  })
  const sessionId = first.sessionId
  await first.dispose()
  const file = join(home, 'sessions', `${sessionId}.jsonl`)
  const lines = (await readFile(file, 'utf8')).split('\n')
  const header = JSON.parse(lines[0] ?? '{}') as { session?: Record<string, unknown> }
  header.session = { ...header.session, budget: { maxInputTokens: 5 } }
  lines[0] = JSON.stringify(header)
  await writeFile(file, lines.join('\n'), 'utf8')
  await assert.rejects(
    () => createHarness({ cwd, home, resume: true, llmFactory: sayUsage(1, 1).factory }),
    /budget.maxTotalTokens is required/,
  )
})

test('5) 显式预算覆盖会话头里的旧预算；非法选项在创建时拒绝', async () => {
  const { cwd, home } = await dirs()
  const first = await createHarness({
    cwd,
    home,
    llmFactory: sayUsage(1, 1).factory,
    budget: { maxTotalTokens: 10 },
  })
  const sessionId = first.sessionId
  await first.dispose()

  const second = await createHarness({
    cwd,
    home,
    resume: true,
    llmFactory: sayUsage(1, 1).factory,
    budget: { maxTotalTokens: 20 },
  })
  try {
    assert.deepEqual(second.budget, { maxTotalTokens: 20 })
    assert.deepEqual((await readSessionMeta(home, sessionId)).budget, { maxTotalTokens: 20 })
  } finally {
    await second.dispose()
  }

  await assert.rejects(
    () => createHarness({ cwd, home, llmFactory: sayUsage(1, 1).factory, budget: { maxTotalTokens: 0 } }),
    /budget.maxTotalTokens must be a positive integer/,
  )
  await assert.rejects(
    () => createHarness({
      cwd,
      home,
      llmFactory: sayUsage(1, 1).factory,
      budget: { maxTotalTokens: 10, unexpected: 1 } as unknown as { maxTotalTokens: number },
    }),
    /budget has unknown field "unexpected"/,
  )
})
