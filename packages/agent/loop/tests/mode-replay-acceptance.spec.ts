/**
 * 构成模式的历史回放独立验收：不读实现，只按公开契约驱动 `createHarness`，
 * 再用 `replayRequests()` 把 record 里的请求重建出来，与脚本 provider 实收请求逐字段对照。
 *
 * 覆盖两片：
 * 1) think-gate / plan-execute / 自定义 gate 模式的每步请求重建，以及 think 步请求工具
 *    导致该轮失败时「只重建真正发出过的请求、不抛异常」；
 * 2) 四个内置模式的端到端阶段序列（react / think-gate / plan-execute / review-critic）。
 *
 * 模型一律是脚本化 llmFactory，不涉及真实网络。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '@new-harness/base'
import type { Harness } from '@new-harness/base'
import type { ChatRequest, ProviderFactory } from '@new-harness/llm'
import { replayRequests } from '@new-harness/loop'

/** 一条用例独占的 cwd 与 home。 */
interface TestDirs {
  readonly cwd: string
  readonly home: string
}

/** 脚本里的模型回复：一段文本，或一次工具调用。 */
type Reply =
  | { readonly text: string }
  | { readonly toolCall: { readonly callId: string; readonly name: string; readonly arguments: string } }

/** 脚本化 provider 的观察面。 */
interface Scripted {
  /** 每次模型调用收到的请求，按调用顺序。 */
  readonly requests: ChatRequest[]
  /** 可注入 `createHarness` 的工厂。 */
  readonly factory: ProviderFactory
}

/** `step/start` 的负载，契约只承诺这三个字段。 */
interface StepStart {
  readonly index: number
  readonly phase: string
  readonly node: string
}

/**
 * 建一个临时 cwd 与 home。
 * @returns 两个目录的绝对路径。
 */
async function makeDirs(): Promise<TestDirs> {
  return {
    cwd: await mkdtemp(join(tmpdir(), 'harness-replay-cwd-')),
    home: await mkdtemp(join(tmpdir(), 'harness-replay-home-')),
  }
}

/**
 * 删除一条用例的临时目录。
 * @param dirs - 用例目录。
 */
async function removeDirs(dirs: TestDirs): Promise<void> {
  await rm(dirs.cwd, { recursive: true, force: true })
  await rm(dirs.home, { recursive: true, force: true })
}

/**
 * 把一段模式文件写进 `<home>/presets/<name>.md`。
 * @param home - 临时 home。
 * @param name - 模式名。
 * @param content - 完整文件内容（front matter + 正文）。
 */
async function writePreset(home: string, name: string, content: string): Promise<void> {
  await mkdir(join(home, 'presets'), { recursive: true })
  await writeFile(join(home, 'presets', `${name}.md`), content, 'utf8')
}

/**
 * 构造按顺序吐回复的 provider，并记录每次请求。
 * @param replies - 第 n 次模型调用要吐的内容。
 * @returns 请求列表与工厂。
 */
function scripted(replies: readonly Reply[]): Scripted {
  const requests: ChatRequest[] = []
  const queue = [...replies]
  const factory: ProviderFactory = () => ({
    async *stream(request: ChatRequest) {
      requests.push(request)
      const reply = queue.shift()
      if (reply === undefined) {
        throw new Error(`模型调用次数超过脚本预期（第 ${requests.length} 次）`)
      }
      if ('toolCall' in reply) {
        yield {
          type: 'tool-call',
          callId: reply.toolCall.callId,
          name: reply.toolCall.name,
          arguments: reply.toolCall.arguments,
        }
        yield { type: 'done', finishReason: 'tool-calls' }
        return
      }
      yield { type: 'text-delta', text: reply.text }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  return { requests, factory }
}

/** 一段普通文本回复。 */
function text(value: string): Reply {
  return { text: value }
}

/** 一次工具调用回复。 */
function toolCall(callId: string, name: string): Reply {
  return { toolCall: { callId, name, arguments: '{}' } }
}

/**
 * 在当前 harness 里声明验收探针工具；名字与内置工具集不重名。
 * @param harness - 已创建 harness。
 */
function declareReadTool(harness: Harness): void {
  harness.ctx.tools.declare({
    name: 'read',
    description: '读取一个路径（验收探针）',
    parameters: { type: 'object' },
    execute: () => ({ content: 'ok' }),
  })
}

/**
 * 取出 record 里所有 `step/start` 负载。
 * @param harness - 已创建 harness。
 * @returns 按记录顺序的 step。
 */
function stepStartsOf(harness: Harness): StepStart[] {
  return harness.record.events()
    .filter((event) => event.type === 'step/start')
    .map((event) => event.data as StepStart)
}

/**
 * 请求里宣告的工具名，排序后用于比较工具集。
 * @param request - 一次模型请求。
 * @returns 工具名列表；没有工具时为空数组。
 */
function toolNamesOf(request: ChatRequest | undefined): string[] {
  return (request?.tools ?? []).map((tool) => tool.name).sort()
}

/**
 * 断言回放结果与实收请求逐条逐字段相等。
 * @param replayed - `replayRequests()` 的返回。
 * @param captured - 脚本 provider 实收的请求，按调用顺序。
 * @param trace - 用例标签，出现在失败信息里。
 */
function assertSameRequests(
  replayed: readonly { readonly step: number; readonly request: ChatRequest }[],
  captured: readonly ChatRequest[],
  trace: string,
): void {
  assert.equal(replayed.length, captured.length, `${trace}：重建条数应等于实际发出的请求数`)
  for (const [index, step] of replayed.entries()) {
    assert.deepEqual(
      step.request,
      captured[index],
      `${trace}：第 ${index + 1} 条重建请求应与实收请求逐字段相等`,
    )
  }
}

/**
 * 跑一个内置模式的一轮，返回阶段序列与请求数。
 * @param name - 内置模式名。
 * @param replies - 脚本回复。
 * @returns 阶段序列、step 与请求数。
 */
async function runBuiltin(name: string, replies: readonly Reply[]): Promise<{
  readonly phases: string[]
  readonly steps: StepStart[]
  readonly requestCount: number
}> {
  const dirs = await makeDirs()
  const llm = scripted(replies)
  let harness: Harness | undefined
  try {
    harness = await createHarness({
      cwd: dirs.cwd,
      home: dirs.home,
      preset: name,
      llmFactory: llm.factory,
    })
    declareReadTool(harness)
    harness.agent.send({ content: '跑一轮' })
    await harness.agent.whenIdle()
    const steps = stepStartsOf(harness)
    return { phases: steps.map((step) => step.phase), steps, requestCount: llm.requests.length }
  } finally {
    await harness?.dispose()
    await removeDirs(dirs)
  }
}

// ---------------------------------------------------------------------------
// A. 构成模式的请求重建
// ---------------------------------------------------------------------------

test('A1) think-gate：gate 回复 act 后，gate 与 react 两步请求都逐字段重建一致', async () => {
  const dirs = await makeDirs()
  const llm = scripted([text('act'), text('动手完成')])
  let harness: Harness | undefined
  try {
    harness = await createHarness({
      cwd: dirs.cwd,
      home: dirs.home,
      preset: 'think-gate',
      generation: { maxTokens: 128, temperature: 0.2, stop: ['END'] },
      llmFactory: llm.factory,
    })
    declareReadTool(harness)

    harness.agent.send({ content: '开始' })
    await harness.agent.whenIdle()

    const steps = stepStartsOf(harness)
    const replayed = replayRequests(harness.record.events())

    // 两次模型调用：gate 决策一次，react 一次。
    assert.equal(llm.requests.length, 2, 'think-gate 一轮应调用两次模型')
    assert.deepEqual(steps.map((step) => step.phase), ['gate', 'react'])
    assert.equal(replayed.length, 2)
    assertSameRequests(replayed, llm.requests, 'think-gate')

    // 重建顺序与日志里的 step 号一致。
    assert.deepEqual(replayed.map((step) => step.step), steps.map((step) => step.index))

    // gate 那条不宣告工具，react 那条带工具：不能是「两条都空」或「两条都带」。
    assert.deepEqual(toolNamesOf(replayed[0]?.request), [], 'gate 请求不应宣告任何工具')
    assert.deepEqual(toolNamesOf(llm.requests[0]), [], '实收的 gate 请求也不应带工具')
    assert.ok(toolNamesOf(replayed[1]?.request).includes('read'), 'react 请求应带上声明的 read 工具')

    // 两步的历史不同：react 请求里应能看到 gate 的回复，不是把 gate 的请求复制一份。
    assert.equal(replayed[0]?.request.messages.at(-1)?.content, '开始')
    assert.equal(
      replayed[1]?.request.messages.some(
        (message) => message.role === 'assistant' && message.content === 'act',
      ),
      true,
      'react 请求的历史里应有 gate 的回复',
    )
    assert.ok(
      (replayed[1]?.request.messages.length ?? 0) > (replayed[0]?.request.messages.length ?? 0),
      'react 请求应比 gate 请求多出历史',
    )

    // 生成参数不能只靠「两边都没有」过关：显式给的值必须经 header 回到重建请求里。
    for (const step of replayed) {
      assert.equal(step.request.maxTokens, 128, '重建请求应带上 maxTokens')
      assert.equal(step.request.temperature, 0.2, '重建请求应带上 temperature')
      assert.deepEqual(step.request.stop, ['END'], '重建请求应带上 stop')
    }
  } finally {
    await harness?.dispose()
    await removeDirs(dirs)
  }
})

test('A2) plan-execute：think→react→think 三次请求都逐字段重建一致', async () => {
  const dirs = await makeDirs()
  const llm = scripted([text('先列计划'), text('执行一步'), text('总结')])
  let harness: Harness | undefined
  try {
    harness = await createHarness({
      cwd: dirs.cwd,
      home: dirs.home,
      preset: 'plan-execute',
      llmFactory: llm.factory,
    })
    declareReadTool(harness)

    harness.agent.send({ content: '做一件事' })
    await harness.agent.whenIdle()

    const steps = stepStartsOf(harness)
    const replayed = replayRequests(harness.record.events())

    assert.equal(llm.requests.length, 3, 'plan-execute 一轮应调用三次模型')
    assert.deepEqual(steps.map((step) => step.phase), ['think', 'react', 'think'])
    assert.equal(replayed.length, 3)
    assertSameRequests(replayed, llm.requests, 'plan-execute')
    assert.deepEqual(replayed.map((step) => step.step), [1, 2, 3])

    // think 不带工具、react 带工具，三条请求的工具面必须与阶段对上。
    assert.deepEqual(toolNamesOf(replayed[0]?.request), [], '第一个 think 步骤不带工具')
    assert.ok(toolNamesOf(replayed[1]?.request).includes('read'), 'react 步骤应带工具')
    assert.deepEqual(toolNamesOf(replayed[2]?.request), [], '第二个 think 步骤不带工具')

    // 历史逐步变长：三段请求若是同一份复制品，这条会失败。
    const lengths = replayed.map((step) => step.request.messages.length)
    assert.deepEqual(
      lengths.every((length, index) => index === 0 || length > (lengths[index - 1] ?? 0)),
      true,
      `请求历史应逐步变长：${lengths.join(',')}`,
    )
  } finally {
    await harness?.dispose()
    await removeDirs(dirs)
  }
})

test('A3) 自定义 gate 命中路由：step 顺序、phase/node 与请求条数一致', async () => {
  const dirs = await makeDirs()
  const llm = scripted([text('act'), text('做完了')])
  let harness: Harness | undefined
  try {
    await writePreset(dirs.home, 'gate-work', [
      '---',
      'description: gate 决策后交给 react',
      'skeleton:',
      '  - id: gate',
      '    gate:',
      '      prompt: 决定是否动手。',
      '      routes:',
      '        act: work',
      '        answer: done',
      '  - id: work',
      '    react: {}',
      '  - id: done',
      '    stop: {}',
      '---',
      '你是验收助手。',
      '',
    ].join('\n'))

    harness = await createHarness({
      cwd: dirs.cwd,
      home: dirs.home,
      preset: 'gate-work',
      llmFactory: llm.factory,
    })
    declareReadTool(harness)

    harness.agent.send({ content: '开始' })
    await harness.agent.whenIdle()

    const steps = stepStartsOf(harness)
    const replayed = replayRequests(harness.record.events())

    // stop 节点不发请求：两段 step 对应两次模型调用。
    assert.deepEqual(steps, [
      { index: 1, phase: 'gate', node: 'gate' },
      { index: 2, phase: 'react', node: 'work' },
    ])
    assert.equal(llm.requests.length, steps.length, '该轮模型调用数应等于 step 数')
    assert.equal(replayed.length, llm.requests.length, '重建条数应等于该轮模型调用数')
    assert.deepEqual(replayed.map((step) => step.step), [1, 2])
    assertSameRequests(replayed, llm.requests, 'gate-work')

    assert.deepEqual(toolNamesOf(replayed[0]?.request), [], 'gate 请求不带工具')
    assert.ok(toolNamesOf(replayed[1]?.request).includes('read'), 'react 请求带工具')
    assert.equal(
      replayed[1]?.request.messages.some(
        (message) => message.role === 'assistant' && message.content === 'act',
      ),
      true,
      'react 请求的历史里应有 gate 命中的回复 act',
    )
  } finally {
    await harness?.dispose()
    await removeDirs(dirs)
  }
})

test('A4) think 步请求工具导致 turn 失败：回放不抛异常，只重建真正发出的请求', async () => {
  const dirs = await makeDirs()
  const llm = scripted([toolCall('t1', 'read')])
  let harness: Harness | undefined
  try {
    await writePreset(dirs.home, 'think-only', [
      '---',
      'skeleton:',
      '  - id: think',
      '    think: 先想清楚。',
      '  - id: done',
      '    stop: {}',
      '---',
      '你是验收助手。',
      '',
    ].join('\n'))

    harness = await createHarness({
      cwd: dirs.cwd,
      home: dirs.home,
      preset: 'think-only',
      llmFactory: llm.factory,
    })
    declareReadTool(harness)

    harness.agent.send({ content: '开始' })
    await assert.rejects(harness.agent.whenIdle(), /must not request tools/)

    const steps = stepStartsOf(harness)
    assert.equal(steps.length, 1, '失败轮只有一步')
    assert.deepEqual(steps, [{ index: 1, phase: 'think', node: 'think' }])
    const turnEnds = harness.record.events()
      .filter((event) => event.type === 'turn/end')
      .map((event) => event.data as { readonly outcome: string })
    assert.deepEqual(turnEnds, [{ steps: 1, outcome: 'failed' }], '工具请求应让这一轮失败')

    // 请求已经发出去了：回放要能重建它，而且不能因为该轮失败就抛异常。
    const events = harness.record.events()
    let replayed: ReturnType<typeof replayRequests> | undefined
    assert.doesNotThrow(() => {
      replayed = replayRequests(events)
    }, '含失败步的日志回放不应抛异常')
    assert.ok(replayed, '失败步的日志也应能回放')
    assert.equal(llm.requests.length, 1, '失败前只发出一次请求')
    assert.equal(replayed.length, llm.requests.length, '重建条数应等于实际发出的请求数')
    assert.deepEqual(replayed[0]?.request, llm.requests[0])
    assert.deepEqual(toolNamesOf(replayed[0]?.request), [], 'think 请求不带工具')
  } finally {
    await harness?.dispose()
    await removeDirs(dirs)
  }
})

// ---------------------------------------------------------------------------
// B. 四个内置模式的端到端阶段序列
// ---------------------------------------------------------------------------

test('B1) 内置 react 一轮只跑 react 阶段', async () => {
  const result = await runBuiltin('react', [text('完成')])
  assert.deepEqual(result.phases, ['react'])
  assert.deepEqual(result.steps.map((step) => step.index), [1])
  assert.ok(
    typeof result.steps[0]?.node === 'string' && (result.steps[0]?.node.length ?? 0) > 0,
    'react 步骤应带 node 标识',
  )
  assert.equal(result.steps.length, result.requestCount, 'step 数应等于模型调用数')
})

test('B2) 内置 think-gate 回复 act 后跑 gate,react', async () => {
  const result = await runBuiltin('think-gate', [text('act'), text('完成')])
  assert.deepEqual(result.phases, ['gate', 'react'])
  assert.equal(result.steps.length, result.requestCount, 'step 数应等于模型调用数')
})

test('B3) 内置 plan-execute 跑 think,react,think', async () => {
  const result = await runBuiltin('plan-execute', [text('计划'), text('执行'), text('总结')])
  assert.deepEqual(result.phases, ['think', 'react', 'think'])
  assert.equal(result.steps.length, result.requestCount, 'step 数应等于模型调用数')
})

test('B4) 内置 review-critic 回复 pass 后跑 react,gate', async () => {
  const result = await runBuiltin('review-critic', [text('初稿'), text('pass')])
  assert.deepEqual(result.phases, ['react', 'gate'])
  assert.equal(result.steps.length, result.requestCount, 'step 数应等于模型调用数')
})

test('B5) 内置 review-critic 回复 revise 后跑 react,gate,react', async () => {
  const result = await runBuiltin('review-critic', [text('初稿'), text('revise'), text('修订稿')])
  assert.deepEqual(result.phases, ['react', 'gate', 'react'])
  assert.equal(result.steps.length, result.requestCount, 'step 数应等于模型调用数')
})
