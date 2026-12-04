/**
 * 模式骨架的独立验收测试：不读实现，只按公开契约驱动 `createHarness`，
 * 用模型请求、record 事件与工具副作用判断行为。
 *
 * 覆盖：缺省骨架与显式 react 等价、think/gate 无工具且不执行工具、阶段顺序
 * 与每轮游标重置、非法骨架在加载期报错、四个内置模式的阶段序列。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '@new-harness/base'
import type { Harness } from '@new-harness/base'
import type { ChatRequest, ProviderFactory } from '@new-harness/llm'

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
  /** 可注入 `createHarness` 的工厂；脚本用尽后的调用会失败。 */
  readonly factory: ProviderFactory
}

/** `step/start` 的负载，契约只承诺这三个字段。 */
interface StepStart {
  readonly index: number
  readonly phase: string
  readonly node: string
}

/** `turn/end` 的负载。 */
interface TurnEnd {
  readonly steps: number
  readonly outcome: string
}

/**
 * 建一个临时 cwd 与 home。
 * @returns 两个目录的绝对路径。
 */
async function makeDirs(): Promise<TestDirs> {
  return {
    cwd: await mkdtemp(join(tmpdir(), 'harness-mode-cwd-')),
    home: await mkdtemp(join(tmpdir(), 'harness-mode-home-')),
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
 * 取出 record 里所有 `step/start` 负载。
 * @param harness - 已创建 harness。
 * @returns 按记录顺序的 step。
 */
function stepsOf(harness: Harness): StepStart[] {
  return harness.record.events()
    .filter((event) => event.type === 'step/start')
    .map((event) => event.data as StepStart)
}

/**
 * 取出 record 里所有 `turn/end` 负载。
 * @param harness - 已创建 harness。
 * @returns 每轮结束时的 steps/outcome。
 */
function turnEndsOf(harness: Harness): TurnEnd[] {
  return harness.record.events()
    .filter((event) => event.type === 'turn/end')
    .map((event) => event.data as TurnEnd)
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
 * 断言创建 harness 时以加载错误失败，并检查错误消息带字段/节点信息。
 * @param content - 非法模式文件。
 * @param expected - 错误消息必须命中的片段。
 */
async function expectLoadError(content: string, expected: readonly RegExp[]): Promise<void> {
  const dirs = await makeDirs()
  try {
    await writePreset(dirs.home, 'invalid', content)
    const llm = scripted([])
    await assert.rejects(
      () => createHarness({ cwd: dirs.cwd, home: dirs.home, preset: 'invalid', llmFactory: llm.factory }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        for (const pattern of expected) assert.match(message, pattern)
        return true
      },
    )
    assert.equal(llm.requests.length, 0, '加载失败前不应发起模型请求')
  } finally {
    await removeDirs(dirs)
  }
}

/**
 * 跑一个内置模式的一轮，返回阶段序列与请求。
 * @param name - 内置模式名。
 * @param replies - 脚本回复。
 * @returns 阶段序列、step 与请求。
 */
async function runBuiltin(name: string, replies: readonly Reply[]): Promise<{
  readonly phases: string[]
  readonly steps: StepStart[]
  readonly requests: ChatRequest[]
}> {
  const dirs = await makeDirs()
  const llm = scripted(replies)
  const harness = await createHarness({
    cwd: dirs.cwd,
    home: dirs.home,
    preset: name,
    llmFactory: llm.factory,
  })
  try {
    harness.agent.send({ content: '跑一轮' })
    await harness.agent.whenIdle()
    const steps = stepsOf(harness)
    return { phases: steps.map((step) => step.phase), steps, requests: llm.requests }
  } finally {
    await harness.dispose()
    await removeDirs(dirs)
  }
}

// ---------------------------------------------------------------------------
// A. 缺省骨架与显式 react 等价
// ---------------------------------------------------------------------------

test('A) 省略 skeleton 与显式 [{ react }] 的工具集、step 数与 phase 序列一致', async () => {
  const implicitDirs = await makeDirs()
  const explicitDirs = await makeDirs()
  try {
    // 无 skeleton：缺省应等价于一个 react 节点，node id 生成为 step1。
    await writePreset(implicitDirs.home, 'plain', '---\ndescription: 缺省骨架\n---\n你是验收助手。\n')
    // 显式骨架：必须与缺省跑出同样的工具面和阶段。
    await writePreset(explicitDirs.home, 'plain', '---\nskeleton:\n  - react: {}\n---\n你是验收助手。\n')

    const implicitLlm = scripted([text('implicit')])
    const explicitLlm = scripted([text('explicit')])
    const implicit = await createHarness({
      cwd: implicitDirs.cwd,
      home: implicitDirs.home,
      preset: 'plain',
      llmFactory: implicitLlm.factory,
    })
    const explicit = await createHarness({
      cwd: explicitDirs.cwd,
      home: explicitDirs.home,
      preset: 'plain',
      llmFactory: explicitLlm.factory,
    })
    try {
      // 两个 harness 都声明同一个工具，确保工具集比较不是空集对空集。
      for (const harness of [implicit, explicit]) {
        harness.ctx.tools.declare({
          name: 'probe_tool',
          description: '验收探针',
          parameters: { type: 'object' },
          execute: () => ({ content: 'ok' }),
        })
      }

      implicit.agent.send({ content: '第一轮' })
      await implicit.agent.whenIdle()
      explicit.agent.send({ content: '第一轮' })
      await explicit.agent.whenIdle()

      const implicitSteps = stepsOf(implicit)
      const explicitSteps = stepsOf(explicit)

      assert.equal(implicitLlm.requests.length, 1, '缺省骨架一轮应只调用一次模型')
      assert.equal(explicitLlm.requests.length, 1, '显式 react 一轮应只调用一次模型')
      assert.deepEqual(implicitSteps, [{ index: 1, phase: 'react', node: 'step1' }])
      assert.deepEqual(explicitSteps, implicitSteps)
      assert.equal(implicitSteps.length, implicitLlm.requests.length, 'step 数应等于模型请求数')
      assert.equal(explicitSteps.length, explicitLlm.requests.length, 'step 数应等于模型请求数')

      const implicitTools = toolNamesOf(implicitLlm.requests[0])
      const explicitTools = toolNamesOf(explicitLlm.requests[0])
      assert.ok(implicitTools.includes('probe_tool'), 'react 请求应带上声明的工具')
      assert.deepEqual(implicitTools, explicitTools, '缺省与显式 react 的工具集应一致')
      assert.equal(implicitSteps.some((step) => step.phase === 'think'), false, '缺省骨架不应有 think 阶段')
      assert.deepEqual(turnEndsOf(implicit), [{ steps: 1, outcome: 'completed' }])
    } finally {
      await implicit.dispose()
      await explicit.dispose()
    }
  } finally {
    await removeDirs(implicitDirs)
    await removeDirs(explicitDirs)
  }
})

// ---------------------------------------------------------------------------
// B. think/gate 不提供工具，react 带工具
// ---------------------------------------------------------------------------

test('B) think 与 gate 请求 tools 为空，react 请求带工具', async () => {
  const dirs = await makeDirs()
  const llm = scripted([text('先想'), text('act'), text('动手完成')])
  try {
    await writePreset(dirs.home, 'think-gate-react', [
      '---',
      'skeleton:',
      '  - id: plan',
      '    think: 先想清楚。',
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

    const harness = await createHarness({
      cwd: dirs.cwd,
      home: dirs.home,
      preset: 'think-gate-react',
      llmFactory: llm.factory,
    })
    try {
      harness.ctx.tools.declare({
        name: 'probe_tool',
        description: '验收探针',
        parameters: { type: 'object' },
        execute: () => ({ content: 'ok' }),
      })

      harness.agent.send({ content: '开始' })
      await harness.agent.whenIdle()

      assert.equal(llm.requests.length, 3)
      assert.deepEqual(stepsOf(harness).map((step) => step.phase), ['think', 'gate', 'react'])
      assert.deepEqual(stepsOf(harness).map((step) => step.node), ['plan', 'gate', 'work'])
      assert.deepEqual(toolNamesOf(llm.requests[0]), [], 'think 请求不应宣告任何工具')
      assert.deepEqual(toolNamesOf(llm.requests[1]), [], 'gate 请求不应宣告任何工具')
      assert.ok(toolNamesOf(llm.requests[2]).includes('probe_tool'), 'react 请求应带上声明的工具')
    } finally {
      await harness.dispose()
    }
  } finally {
    await removeDirs(dirs)
  }
})

// ---------------------------------------------------------------------------
// C. think/gate 请求工具时该步失败，且工具不执行
// ---------------------------------------------------------------------------

test('C1) think 阶段模型请求工具时该步失败且工具未执行', async () => {
  const dirs = await makeDirs()
  const marker = join(dirs.cwd, 'think-tool-side-effect.txt')
  const llm = scripted([toolCall('t1', 'mark_think_tool')])
  try {
    await writePreset(dirs.home, 'think-with-tool', [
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

    const harness = await createHarness({
      cwd: dirs.cwd,
      home: dirs.home,
      preset: 'think-with-tool',
      llmFactory: llm.factory,
    })
    try {
      harness.ctx.tools.declare({
        name: 'mark_think_tool',
        description: '写标记文件',
        parameters: { type: 'object' },
        execute: () => {
          writeFileSync(marker, 'executed', 'utf8')
          return { content: 'should not run' }
        },
      })

      harness.agent.send({ content: '开始' })
      await assert.rejects(harness.agent.whenIdle(), /think node "think" must not request tools/)

      assert.equal(existsSync(marker), false, 'think 阶段请求的工具不应执行')
      assert.equal(
        harness.record.events().filter((event) => event.type === 'tool/result').length,
        0,
        '失败的 think step 不应写 tool/result',
      )
      assert.deepEqual(turnEndsOf(harness), [{ steps: 1, outcome: 'failed' }])
      assert.deepEqual(stepsOf(harness), [{ index: 1, phase: 'think', node: 'think' }])
    } finally {
      await harness.dispose()
    }
  } finally {
    await removeDirs(dirs)
  }
})

test('C2) gate 阶段模型请求工具时该步失败且工具未执行', async () => {
  const dirs = await makeDirs()
  const marker = join(dirs.cwd, 'gate-tool-side-effect.txt')
  const llm = scripted([toolCall('g1', 'mark_gate_tool')])
  try {
    await writePreset(dirs.home, 'gate-with-tool', [
      '---',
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

    const harness = await createHarness({
      cwd: dirs.cwd,
      home: dirs.home,
      preset: 'gate-with-tool',
      llmFactory: llm.factory,
    })
    try {
      harness.ctx.tools.declare({
        name: 'mark_gate_tool',
        description: '写标记文件',
        parameters: { type: 'object' },
        execute: () => {
          writeFileSync(marker, 'executed', 'utf8')
          return { content: 'should not run' }
        },
      })

      harness.agent.send({ content: '开始' })
      await assert.rejects(harness.agent.whenIdle(), /gate node "gate" must not request tools/)

      assert.equal(existsSync(marker), false, 'gate 阶段请求的工具不应执行')
      assert.equal(
        harness.record.events().filter((event) => event.type === 'tool/result').length,
        0,
        '失败的 gate step 不应写 tool/result',
      )
      assert.deepEqual(turnEndsOf(harness), [{ steps: 1, outcome: 'failed' }])
      assert.deepEqual(stepsOf(harness), [{ index: 1, phase: 'gate', node: 'gate' }])
    } finally {
      await harness.dispose()
    }
  } finally {
    await removeDirs(dirs)
  }
})

// ---------------------------------------------------------------------------
// D. 声明顺序、每轮游标重置、step 数与 node 标识
// ---------------------------------------------------------------------------

test('D1) [think, react] 按声明顺序执行，连续两轮的第二轮从 think 重新开始', async () => {
  const dirs = await makeDirs()
  const llm = scripted([text('第一轮想法'), text('第一轮执行'), text('第二轮想法'), text('第二轮执行')])
  try {
    await writePreset(dirs.home, 'think-react', [
      '---',
      'skeleton:',
      '  - id: plan',
      '    think: 先想再执行。',
      '  - id: work',
      '    react: {}',
      '---',
      '你是验收助手。',
      '',
    ].join('\n'))

    const harness = await createHarness({
      cwd: dirs.cwd,
      home: dirs.home,
      preset: 'think-react',
      llmFactory: llm.factory,
    })
    try {
      harness.agent.send({ content: '第一轮' })
      await harness.agent.whenIdle()
      const firstSteps = stepsOf(harness)
      const firstRequestCount = llm.requests.length

      harness.agent.send({ content: '第二轮' })
      await harness.agent.whenIdle()
      const allSteps = stepsOf(harness)
      const secondSteps = allSteps.slice(firstSteps.length)
      const secondRequestCount = llm.requests.length - firstRequestCount

      assert.deepEqual(firstSteps.map((step) => step.phase), ['think', 'react'])
      assert.deepEqual(firstSteps.map((step) => step.node), ['plan', 'work'])
      assert.equal(firstSteps.length, firstRequestCount, '第一轮 step 数应等于模型请求数')

      // 游标按轮重置：第二轮仍从 think 开始，而不是接着上一轮的状态。
      assert.deepEqual(secondSteps.map((step) => step.phase), ['think', 'react'])
      assert.deepEqual(secondSteps.map((step) => step.node), ['plan', 'work'])
      assert.equal(secondSteps.length, secondRequestCount, '第二轮 step 数应等于该轮模型请求数')
      assert.equal(allSteps.length, llm.requests.length, '全部 step 数应等于全部模型请求数')
      for (const step of allSteps) {
        assert.ok(step.node === 'plan' || step.node === 'work', `step.node 应来自骨架：${step.node}`)
      }
      assert.deepEqual(turnEndsOf(harness), [
        { steps: 2, outcome: 'completed' },
        { steps: 2, outcome: 'completed' },
      ])
    } finally {
      await harness.dispose()
    }
  } finally {
    await removeDirs(dirs)
  }
})

test('D2) [react, think] 不会把 think 硬编码到最前面', async () => {
  const dirs = await makeDirs()
  const llm = scripted([text('先做'), text('回想')])
  try {
    await writePreset(dirs.home, 'react-think', [
      '---',
      'skeleton:',
      '  - id: act',
      '    react: {}',
      '  - id: reflect',
      '    think: 做完再想。',
      '---',
      '你是验收助手。',
      '',
    ].join('\n'))

    const harness = await createHarness({
      cwd: dirs.cwd,
      home: dirs.home,
      preset: 'react-think',
      llmFactory: llm.factory,
    })
    try {
      harness.agent.send({ content: '开始' })
      await harness.agent.whenIdle()

      const steps = stepsOf(harness)
      assert.deepEqual(steps.map((step) => step.phase), ['react', 'think'])
      assert.deepEqual(steps.map((step) => step.node), ['act', 'reflect'])
      assert.equal(steps.length, llm.requests.length, 'step 数应等于模型请求数')
      assert.ok(toolNamesOf(llm.requests[0]).length > 0, 'react 请求应带工具')
      assert.deepEqual(toolNamesOf(llm.requests[1]), [], 'think 请求不应带工具')
    } finally {
      await harness.dispose()
    }
  } finally {
    await removeDirs(dirs)
  }
})

// ---------------------------------------------------------------------------
// E. 非法骨架在加载期报错，且错误带字段/节点信息
// ---------------------------------------------------------------------------

test('E1) 空 skeleton 数组在加载期报错', async () => {
  await expectLoadError('---\nskeleton: []\n---\n正文\n', [/skeleton/, /non-empty/])
})

test('E2) 跳到未知节点在加载期报错', async () => {
  await expectLoadError([
    '---',
    'skeleton:',
    '  - id: a',
    '    think: 想。',
    '    next: ghost',
    '---',
    '正文',
    '',
  ].join('\n'), [/skeleton\[0\]\.next/, /unknown/, /ghost/])
})

test('E3) 回跳在加载期报错', async () => {
  await expectLoadError([
    '---',
    'skeleton:',
    '  - id: a',
    '    think: 想。',
    '  - id: b',
    '    gate:',
    '      prompt: 选。',
    '      routes:',
    '        back: a',
    '---',
    '正文',
    '',
  ].join('\n'), [/skeleton\[1\]\.gate\.routes\.back/, /backward/, /"a"/])
})

test('E4) 不可达节点在加载期报错', async () => {
  await expectLoadError([
    '---',
    'skeleton:',
    '  - id: a',
    '    think: 想。',
    '    next: c',
    '  - id: b',
    '    react: {}',
    '  - id: c',
    '    stop: {}',
    '---',
    '正文',
    '',
  ].join('\n'), [/skeleton/, /unreachable/, /"b"/])
})

test('E5) 重复 id 与未知节点键也在加载期报错', async () => {
  await expectLoadError([
    '---',
    'skeleton:',
    '  - id: dup',
    '    think: 想。',
    '  - id: dup',
    '    stop: {}',
    '---',
    '正文',
    '',
  ].join('\n'), [/skeleton/, /duplicate/, /"dup"/])

  await expectLoadError([
    '---',
    'skeleton:',
    '  - id: a',
    '    dance: {}',
    '---',
    '正文',
    '',
  ].join('\n'), [/skeleton\[0\]/, /think\/react\/gate\/stop/])
})

// ---------------------------------------------------------------------------
// F. 四个内置模式的阶段序列
// ---------------------------------------------------------------------------

test('F1) 内置 react 一轮只跑 react 阶段', async () => {
  const result = await runBuiltin('react', [text('完成')])
  assert.deepEqual(result.phases, ['react'])
  assert.equal(result.steps.length, result.requests.length)
})

test('F2) 内置 think-gate 回复 act 后跑 gate,react', async () => {
  const result = await runBuiltin('think-gate', [text('act'), text('完成')])
  assert.deepEqual(result.phases, ['gate', 'react'])
  assert.equal(result.steps.length, result.requests.length)
})

test('F3) 内置 plan-execute 跑 think,react,think', async () => {
  const result = await runBuiltin('plan-execute', [text('计划'), text('执行'), text('总结')])
  assert.deepEqual(result.phases, ['think', 'react', 'think'])
  assert.equal(result.steps.length, result.requests.length)
})

test('F4) 内置 review-critic 回复 pass 后跑 react,gate', async () => {
  const result = await runBuiltin('review-critic', [text('pass'), text('pass')])
  assert.deepEqual(result.phases, ['react', 'gate'])
  assert.equal(result.steps.length, result.requests.length)
})
