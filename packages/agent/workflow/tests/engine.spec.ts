/**
 * Workflow 进程级运行时契约（真实 fork 子进程，stub runAgent 不碰模型）：
 *
 * agent/parallel/pipeline/phase/log 的 RPC 往返、并发与总量上限、parallel/pipeline
 * item 上限、整体超时与同步片超时、超时/取消 kill 子进程并中止 subagent、崩溃与
 * 通道断开、完成结果保留、JSON 校验、长度上限和脚本隔离面。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runWorkflowScript } from '../src/engine.ts'
import type { WorkflowAgentOptions, WorkflowHooks, WorkflowOutcome } from '../src/types.ts'

/** 记录 agent 调用的 stub。 */
interface Stub {
  /** 交给引擎的 hooks。 */
  readonly hooks: WorkflowHooks
  /** 按调用顺序记录的 prompt 与选项。 */
  readonly calls: Array<{ prompt: string; options: WorkflowAgentOptions }>
}

/**
 * 造一个记录调用的 runAgent stub。
 * @param handler - 按 prompt/选项返回文本或抛错。
 * @returns hooks 与调用记录。
 */
function stub(handler: (prompt: string, options: WorkflowAgentOptions) => Promise<string> | string): Stub {
  const calls: Stub['calls'] = []
  return {
    calls,
    hooks: {
      async runAgent(prompt, options) {
        calls.push({ prompt, options })
        return await handler(prompt, options)
      },
    },
  }
}

/**
 * 反复让出事件循环直到条件成立；超时则失败。
 * @param predicate - 条件。
 * @param timeoutMs - 最长等待毫秒。
 * @param what - 超时消息里描述的对象。
 */
async function waitFor(predicate: () => boolean, timeoutMs = 5_000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

/**
 * 给异步用例加一层截止时间，防止挂起的 Promise 拖死测试进程。
 * @param promise - 待等待的 Promise。
 * @param timeoutMs - 截止毫秒。
 * @returns Promise 结果。
 */
async function withDeadline<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`test deadline of ${timeoutMs}ms exceeded`)), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/**
 * 等子进程真正消失（被 kill 后退出是异步的）。
 * @param pid - 子进程 pid。
 * @param timeoutMs - 最长等待毫秒。
 */
async function waitForProcessExit(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`child process ${pid} is still alive`)
}

/**
 * 提取失败结果；成功时直接失败。
 * @param outcome - 引擎结果。
 * @returns 失败结果。
 */
function failureOf(outcome: WorkflowOutcome): Extract<WorkflowOutcome, { ok: false }> {
  if (outcome.ok) assert.fail(`expected a failed workflow, got: ${JSON.stringify(outcome)}`)
  return outcome
}

test('1) agent 顺序执行并返回最终 JSON 值', async () => {
  const record = stub((prompt) => `done:${prompt}`)
  const outcome = await runWorkflowScript(
    "const a = await agent('one', { label: 'A' }); const b = await agent('two'); return { a, b }",
    record.hooks,
  )
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.deepEqual(outcome.result, { a: 'done:one', b: 'done:two' })
  assert.equal(outcome.agents.length, 2)
  assert.equal(outcome.agents[0]?.label, 'A')
  assert.equal(outcome.agents[1]?.label, 'two')
  assert.deepEqual(record.calls.map((call) => call.prompt), ['one', 'two'])
  assert.deepEqual(outcome.phases, [])
  assert.deepEqual(outcome.logs, [])
})

test('2) parallel 真正并发，结果顺序与入参一致', async () => {
  let active = 0
  let maxActive = 0
  const releases: Array<() => void> = []
  const record = stub(async (prompt) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    await new Promise<void>((resolve) => releases.push(() => { active -= 1; resolve() }))
    return `value:${prompt}`
  })
  const pending = runWorkflowScript(
    "return await parallel([() => agent('a'), () => agent('b'), () => agent('c')])",
    record.hooks,
    { timeoutMs: 15_000 },
  )
  await waitFor(() => record.calls.length === 3, 5_000, 'three parallel agent calls')
  assert.equal(maxActive, 3)
  for (const release of releases.splice(0)) release()
  const outcome = await withDeadline(pending, 15_000)
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.deepEqual(outcome.result, ['value:a', 'value:b', 'value:c'])
  assert.equal(outcome.agents.length, 3)
})

test('3) pipeline：每个 item 顺序过 stages，不同 item 并发', async () => {
  const outcome = await runWorkflowScript(
    `const out = await pipeline([1, 2],
      async (n) => { log('s1:' + n); return await Promise.resolve(n + 1) },
      async (n) => { log('s2:' + n); return n * 2 })
     return out`,
    {
      async runAgent() {
        throw new Error('pipeline test must not call agent()')
      },
    },
  )
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.deepEqual(outcome.result, [4, 6])
  assert.deepEqual(outcome.logs.map((entry) => entry.message).sort(), ['s1:1', 's1:2', 's2:2', 's2:3'])
})

test('4) phase/log 按调用顺序记录，并随结果返回', async () => {
  const outcome = await runWorkflowScript(
    "phase('collect'); log('start'); await agent('x'); phase('summarize'); return { ok: true }",
    stub(() => 'x').hooks,
  )
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.deepEqual(outcome.phases.map((phase) => phase.name), ['collect', 'summarize'])
  assert.deepEqual(outcome.logs.map((log) => log.message), ['start'])
  assert.deepEqual(outcome.result, { ok: true })
})

test('5) 脚本抛错：工具视角失败，但已完成的 subagent 结果保留', async () => {
  const outcome = await runWorkflowScript(
    "const first = await agent('first'); throw new Error('boom: ' + first)",
    stub((prompt) => `done:${prompt}`).hooks,
  )
  const failure = failureOf(outcome)
  assert.equal(failure.errorKind, 'script')
  assert.match(failure.error, /boom: done:first/)
  assert.equal(failure.agents.length, 1)
  assert.equal(failure.agents[0]?.result, 'done:first')
  assert.equal(failure.agents[0]?.error, undefined)
})

test('6) agent 失败会 reject；未捕获时脚本失败，之前完成的结果仍在', async () => {
  const outcome = await runWorkflowScript(
    "await agent('ok'); await agent('bad')",
    stub((prompt) => {
      if (prompt === 'bad') throw new Error('subagent exploded')
      return `done:${prompt}`
    }).hooks,
  )
  const failure = failureOf(outcome)
  assert.match(failure.error, /agent .*failed: subagent exploded/)
  assert.deepEqual(failure.agents.map((agent) => `${agent.prompt}:${agent.result ?? agent.error}`), [
    'ok:done:ok',
    'bad:subagent exploded',
  ])
})

test('7) 脚本可以 catch agent 失败并继续，失败记录仍保留', async () => {
  const outcome = await runWorkflowScript(
    `let fallback = ''
     try { await agent('bad') } catch (error) { fallback = 'caught' }
     return { fallback }`,
    stub(() => {
      throw new Error('nope')
    }).hooks,
  )
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.deepEqual(outcome.result, { fallback: 'caught' })
  assert.equal(outcome.agents.length, 1)
  assert.equal(outcome.agents[0]?.error, 'nope')
})

test('8) 整体超时：kill 子进程、中止已启动的 subagent，并保留记录', async () => {
  let aborted = false
  let pid: number | undefined
  const record = stub(async () => {
    await new Promise(() => {})
    return 'never'
  })
  const outcome = await withDeadline(runWorkflowScript(
    "await agent('slow')",
    {
      async runAgent(prompt, options, signal) {
        signal.addEventListener('abort', () => { aborted = true }, { once: true })
        return await record.hooks.runAgent(prompt, options, signal)
      },
    },
    { timeoutMs: 2_000, onRuntimeStart: (value) => { pid = value } },
  ), 15_000)
  const failure = failureOf(outcome)
  assert.equal(failure.errorKind, 'timeout')
  assert.match(failure.error, /timed out after 2000ms/)
  assert.equal(failure.agents.length, 1, 'the started agent record must survive the killed runtime')
  assert.ok(aborted, 'the abort signal was not delivered to the subagent hook')
  if (pid === undefined) assert.fail('onRuntimeStart did not report the child pid')
  await waitForProcessExit(pid)
})

test('9) 同步初始片超时：死循环在 vm 同步期内被拦住', async () => {
  const started = Date.now()
  const outcome = await withDeadline(runWorkflowScript(
    'while (true) {}',
    stub(() => 'x').hooks,
    { timeoutMs: 20_000, syncSliceTimeoutMs: 200 },
  ), 15_000)
  const failure = failureOf(outcome)
  assert.equal(failure.errorKind, 'timeout')
  assert.match(failure.error, /synchronous slice limit/)
  assert.ok(Date.now() - started < 10_000)
})

test('10) 隔离：脚本看不到 require/process/fetch/module，动态 eval 被禁止', async () => {
  const names = await runWorkflowScript(
    "return { require: typeof require, process: typeof process, fetch: typeof fetch, module: typeof module, globalProcess: typeof globalThis.process, fs: typeof globalThis.require }",
    stub(() => 'x').hooks,
  )
  assert.equal(names.ok, true)
  if (!names.ok) return
  assert.deepEqual(names.result, {
    require: 'undefined',
    process: 'undefined',
    fetch: 'undefined',
    module: 'undefined',
    globalProcess: 'undefined',
    fs: 'undefined',
  })

  const requireOutcome = await runWorkflowScript(
    "try { require('node:fs') } catch (error) { return 'blocked:' + error.name }",
    stub(() => 'x').hooks,
  )
  assert.equal(requireOutcome.ok, true)
  if (!requireOutcome.ok) return
  assert.match(String(requireOutcome.result), /^blocked:/)

  const evalOutcome = await runWorkflowScript("return eval('1 + 1')", stub(() => 'x').hooks)
  assert.equal(failureOf(evalOutcome).errorKind, 'script')
})

test('11) 返回值必须可 JSON 序列化；undefined 归一成 null', async () => {
  const bigint = await runWorkflowScript('return 10n', stub(() => 'x').hooks)
  assert.equal(failureOf(bigint).errorKind, 'invalid-result')

  const circular = await runWorkflowScript('const a = {}; a.self = a; return a', stub(() => 'x').hooks)
  assert.equal(failureOf(circular).errorKind, 'invalid-result')

  const empty = await runWorkflowScript('const x = 1', stub(() => 'x').hooks)
  assert.equal(empty.ok, true)
  if (!empty.ok) return
  assert.equal(empty.result, null)
})

test('12) 长度上限与非法调用都明确失败', async () => {
  const tooLong = await runWorkflowScript('return 1', stub(() => 'x').hooks, { maxScriptLength: 4 })
  assert.equal(failureOf(tooLong).errorKind, 'invalid-script')

  const badParallel = await runWorkflowScript('return await parallel([1])', stub(() => 'x').hooks)
  assert.match(failureOf(badParallel).error, /parallel\(\) expects an array of functions/)

  const badAgent = await runWorkflowScript("return await agent('x', { unknown: 1 })", stub(() => 'x').hooks)
  assert.match(failureOf(badAgent).error, /unknown field "unknown"/)
})

test('13) parallel 中的 agent 失败会让整个脚本失败，不静默吞', async () => {
  const outcome = await runWorkflowScript(
    "return await parallel([() => agent('ok'), () => agent('bad')])",
    stub((prompt) => {
      if (prompt === 'bad') throw new Error('bad subagent')
      return 'fine'
    }).hooks,
  )
  const failure = failureOf(outcome)
  assert.equal(failure.errorKind, 'script')
  assert.match(failure.error, /bad subagent/)
  assert.equal(failure.agents.length, 2)
  assert.equal(failure.agents.find((agent) => agent.prompt === 'ok')?.result, 'fine')
})

test('14) 并发上限是硬上限：超出的请求排队，不并发启动', async () => {
  let active = 0
  let maxActive = 0
  const record = stub(async (prompt) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    await new Promise((resolve) => setTimeout(resolve, 30))
    active -= 1
    return prompt
  })
  const outcome = await withDeadline(runWorkflowScript(
    "return await parallel([() => agent('a'), () => agent('b'), () => agent('c'), () => agent('d')])",
    record.hooks,
    { maxConcurrentAgents: 2, maxTotalAgents: 8, timeoutMs: 20_000 },
  ), 20_000)
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.deepEqual(outcome.result, ['a', 'b', 'c', 'd'])
  assert.equal(outcome.agents.length, 4)
  assert.equal(maxActive, 2, 'the runtime exceeded the concurrent agent cap')
})

test('15) 总量上限是硬上限：超过的 agent() 被拒绝且不产生记录', async () => {
  const outcome = await runWorkflowScript(
    `const done = []
     for (const name of ['a', 'b', 'c']) {
       try { done.push(await agent(name)) } catch (error) { done.push('failed:' + error.message) }
     }
     return done`,
    stub((prompt) => prompt).hooks,
    { maxTotalAgents: 2, timeoutMs: 20_000 },
  )
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  const values = outcome.result as string[]
  assert.deepEqual(values.slice(0, 2), ['a', 'b'])
  assert.match(values[2] ?? '', /agent limit exceeded: at most 2 agents/)
  assert.equal(outcome.agents.length, 2)
})

test('16) parallel/pipeline item 上限：超限调用直接失败', async () => {
  const parallelOver = await runWorkflowScript(
    'return await parallel([() => 1, () => 2, () => 3])',
    stub(() => 'x').hooks,
    { maxParallelItems: 2 },
  )
  assert.match(failureOf(parallelOver).error, /parallel\(\) accepts at most 2 items per call \(got 3\)/)

  const pipelineOver = await runWorkflowScript(
    'return await pipeline([1, 2, 3], async (value) => value)',
    stub(() => 'x').hooks,
    { maxParallelItems: 2 },
  )
  assert.match(failureOf(pipelineOver).error, /pipeline\(\) accepts at most 2 items per call \(got 3\)/)
})

test('17) 子进程崩溃：工具视角是 crash，已启动的记录与进度保留', async () => {
  let pid: number | undefined
  let started = false
  const pending = runWorkflowScript(
    "phase('p'); log('l'); await agent('hang')",
    {
      async runAgent() {
        started = true
        await new Promise(() => {})
        return 'never'
      },
    },
    { timeoutMs: 20_000, onRuntimeStart: (value) => { pid = value } },
  )
  await waitFor(() => started && pid !== undefined, 10_000, 'the child runtime to start an agent')
  if (pid === undefined) assert.fail('onRuntimeStart did not report the child pid')
  process.kill(pid, 'SIGKILL')
  const outcome = await withDeadline(pending, 15_000)
  const failure = failureOf(outcome)
  assert.equal(failure.errorKind, 'crash')
  assert.match(failure.error, /exited unexpectedly/)
  assert.equal(failure.agents.length, 1)
  assert.match(String(failure.agents[0]?.error), /ended before the agent finished/)
  assert.deepEqual(failure.phases.map((phase) => phase.name), ['p'])
  assert.deepEqual(failure.logs.map((log) => log.message), ['l'])
})

test('18) 外部取消：kill 子进程并中止已启动的 subagent', async () => {
  const controller = new AbortController()
  let aborted = false
  let pid: number | undefined
  let started = false
  const pending = runWorkflowScript(
    "await agent('slow')",
    {
      async runAgent(_prompt, _options, signal) {
        started = true
        signal.addEventListener('abort', () => { aborted = true }, { once: true })
        await new Promise(() => {})
        return 'never'
      },
    },
    { timeoutMs: 20_000, signal: controller.signal, onRuntimeStart: (value) => { pid = value } },
  )
  await waitFor(() => started && pid !== undefined, 10_000, 'the child runtime to start an agent')
  controller.abort()
  const outcome = await withDeadline(pending, 15_000)
  const failure = failureOf(outcome)
  assert.equal(failure.errorKind, 'cancelled')
  assert.ok(aborted, 'cancel did not abort the running subagent')
  if (pid === undefined) assert.fail('onRuntimeStart did not report the child pid')
  await waitForProcessExit(pid)
})
