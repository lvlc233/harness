/**
 * compaction 接线级集成测试：真实 `createHarness` 组装（core/tools/host 行）、真实
 * record/loop、真实 `Compaction` 服务，模型是脚本化 provider。
 *
 * 覆盖两件 loop 测试不碰的事：`loop/before-step` 的压力压缩真的写入检查点并让下一步
 * 请求变短；`loop/context-overflow` 的恢复真的由压缩服务完成、loop 重试后本轮成功。
 * 两条都用 `replayRequests()` 与实发请求逐字段对照。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SUMMARY_INSTRUCTION } from '@new-harness/compaction'
import { createHarness } from '../src/index.ts'
import type { Harness } from '../src/index.ts'
import { loadProfile } from '@new-harness/profile'
import { replayRequests } from '@new-harness/loop'
import type { ChatRequest, ProviderFactory, StreamEvent } from '@new-harness/llm'

/** provider 的上下文窗口终止事件原文；只进日志，不上用户面。 */
const CONTEXT_WINDOW_RAW = 'prompt is too long: 210000 tokens > 200000 tokens'

/** 摘要返回的检查点正文；八节结构不是本测试的契约，只要求非空且短。 */
const SUMMARY_REPLY = '## 目标与约束\n- （无）\n\n## 下一步\n- 继续'

/** 一段固定回复的流事件。 */
const say = (text: string): StreamEvent[] => [
  { type: 'text-delta', text },
  { type: 'done', finishReason: 'stop' },
]

/**
 * 判断一次调用是不是压缩服务的摘要请求：摘要请求的最后一条就是固定指令。
 * @param request - provider 收到的请求。
 * @returns 是摘要请求时为 true。
 */
function isSummaryRequest(request: ChatRequest): boolean {
  return request.messages.at(-1)?.content === SUMMARY_INSTRUCTION
}

/**
 * 建一个临时 cwd/home，并写一份只覆盖 compaction 行的 profile。
 * @param config - compaction 行的 config；省略时不写 profile 文件。
 * @returns cwd 与 home。
 */
async function dirs(config?: Readonly<Record<string, unknown>>): Promise<{ cwd: string; home: string }> {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-compact-int-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-compact-int-home-'))
  if (config !== undefined) {
    await mkdir(join(home, 'profiles', 'default'), { recursive: true })
    await writeFile(
      join(home, 'profiles', 'default', 'profile.json'),
      JSON.stringify({ compose: [{ id: 'compaction', config }] }),
      'utf8',
    )
  }
  return { cwd, home }
}

/**
 * 脚本化 provider：摘要请求固定回检查点正文；其它请求按队列发事件，用尽后回 `ok`。
 * @param scripts - 非摘要请求依次消费的事件段。
 * @returns 工厂、收到的全部请求与被区分的步骤请求。
 */
function scripted(scripts: readonly (readonly StreamEvent[])[] = []): {
  readonly factory: ProviderFactory
  readonly requests: ChatRequest[]
  readonly stepRequests: ChatRequest[]
} {
  const requests: ChatRequest[] = []
  const stepRequests: ChatRequest[] = []
  const queue = scripts.map((events) => [...events])
  const factory: ProviderFactory = () => ({
    async *stream(request) {
      requests.push(request)
      if (isSummaryRequest(request)) {
        yield* say(SUMMARY_REPLY)
        return
      }
      stepRequests.push(request)
      const events = queue.shift() ?? say('ok')
      for (const event of events) yield event
    },
  })
  return { factory, requests, stepRequests }
}

/**
 * 断言每一步的实发请求都能从 record 逐字段重建。
 * @param harness - 目标 harness。
 * @param stepRequests - provider 实际收到的步骤请求。
 */
function assertReplayable(harness: Harness, stepRequests: readonly ChatRequest[]): void {
  const replayed = replayRequests(harness.record.events())
  assert.equal(replayed.length, stepRequests.length, 'replay 步数与实发步骤数一致')
  for (const [index, replayedStep] of replayed.entries()) {
    assert.deepEqual(replayedStep.request, stepRequests[index], `第 ${index + 1} 步请求逐字段相等`)
  }
}

/**
 * 取一条 user 消息的文本；断言里只关心文本正文。
 * @param message - `LlmMessage`。
 * @returns 文本内容；块数组拼出文本块。
 */
function textOf(message: ChatRequest['messages'][number]): string {
  if (typeof message.content === 'string') return message.content
  return (message.content ?? []).map((block) => (block.type === 'text' ? block.text : '')).join('')
}

test('压力压缩：before-step 写检查点，下一步请求折叠成检查点消息，回放逐字段相等', async () => {
  const { cwd, home } = await dirs({
    historyBudgetTokens: 6000,
    retainTokens: 100,
    summary: { maxTokens: 64 },
  })
  const profile = await loadProfile(home)
  // 阈值 6000：两轮 20k 字符的消息在第二轮发请求前越过阈值，保留量只有 100。
  const { factory, requests, stepRequests } = scripted()
  const harness = await createHarness({ cwd, home, llmFactory: factory, profile })
  try {
    for (let index = 0; index < 2; index += 1) {
      harness.agent.send({ content: `message ${index} ${'x'.repeat(20_000)}` })
      await harness.agent.whenIdle()
    }

    // 第二轮发出前（before-step）写入了压力检查点，不是手动入口。
    const checkpoints = harness.record.events().filter((event) => event.type === 'compaction/checkpoint')
    assert.equal(checkpoints.length, 1)
    assert.equal((checkpoints[0]!.data as { trigger: string }).trigger, 'pressure')
    // 摘要调用是一次真实 provider 调用，但不在步骤请求里。
    assert.equal(requests.length, stepRequests.length + 1)

    assert.equal(stepRequests.length, 2)
    // 临时上下文始终紧挨当前提问，不进入压缩历史。
    assert.equal(stepRequests[0]!.messages.length, 3)
    assert.match(textOf(stepRequests[0]!.messages[1]!), /^\[Harness context\]\n/)
    assert.match(textOf(stepRequests[0]!.messages[2]!), /^message 0 /)
    // 第二步的历史被折叠：最早两条换成一条检查点消息，请求因此变短。
    assert.equal(stepRequests[1]!.messages.length, 4)
    assert.match(textOf(stepRequests[1]!.messages[1]!), /上下文检查点/)
    assert.match(textOf(stepRequests[1]!.messages[2]!), /^\[Harness context\]\n/)
    assert.match(textOf(stepRequests[1]!.messages[3]!), /^message 1 /)
    const summary = requests.find(isSummaryRequest)!
    assert.ok(summary.messages.every((message) => !textOf(message).includes('[Harness context]')))

    assertReplayable(harness, stepRequests)
  } finally {
    await harness.dispose()
  }
})

test('溢出恢复：第一次 CONTEXT_WINDOW 后压缩写检查点，重试成功、本轮完成且可回放', async () => {
  // 不写 profile：走行自带缺省预算（远高于历史，压力门不触发），只有溢出恢复会压。
  const { cwd, home } = await dirs()
  const { factory, requests, stepRequests } = scripted([
    say('ok'),
    [{ type: 'error', code: 'CONTEXT_WINDOW', message: CONTEXT_WINDOW_RAW }],
  ])
  const harness = await createHarness({ cwd, home, llmFactory: factory })
  try {
    harness.agent.send({ content: `first ${'x'.repeat(5000)}` })
    await harness.agent.whenIdle()
    harness.agent.send({ content: 'second turn that overflows once' })
    await harness.agent.whenIdle()

    // 本轮完成，不是失败收尾。
    const turnEnds = harness.record.events().filter((event) => event.type === 'turn/end')
    assert.deepEqual((turnEnds.at(-1)!.data as { outcome: string }).outcome, 'completed')

    // 溢出恢复由真实压缩服务完成：写了一条 overflow 检查点。
    const checkpoints = harness.record.events().filter((event) => event.type === 'compaction/checkpoint')
    assert.equal(checkpoints.length, 1)
    assert.equal((checkpoints[0]!.data as { trigger: string }).trigger, 'overflow')

    // 一次 step 里两次真实调用：第一次失败、第二次成功（第一条 attempt 属于上一轮）。
    const attempts = harness.record.events()
      .filter((event) => event.type === 'assistant/attempt')
      .map((event) => event.data as { attempt: number; outcome: string })
    assert.deepEqual(attempts.slice(-2).map((attempt) => attempt.outcome), ['failed', 'completed'])

    // 重试请求带着检查点：首次尝试只有原始历史，重试的 system 之后是检查点消息。
    assert.equal(stepRequests.length, 3)
    assert.doesNotMatch(textOf(stepRequests[1]!.messages[1]!), /上下文检查点/)
    assert.match(textOf(stepRequests[2]!.messages[1]!), /上下文检查点/)
    // 三次步骤请求 + 一次摘要调用；摘要在重试之前发生。
    assert.equal(requests.length, 4)
    assert.equal(isSummaryRequest(requests[2]!), true)

    assertReplayable(harness, stepRequests)
  } finally {
    await harness.dispose()
  }
})
