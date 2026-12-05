/**
 * Workflow 纯引擎契约（stub runAgent，不碰真实模型）：
 *
 * agent/parallel/pipeline 的顺序与并发、phase/log、返回值、subagent 失败传播、
 * 脚本错误/超时、已完成结果保留、JSON 校验、长度上限与 vm 隔离面。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runWorkflowScript } from '../src/engine.ts'
import type { WorkflowAgentOptions, WorkflowHooks } from '../src/types.ts'

/**
 * 造一个记录调用的 runAgent stub。
 * @param handler - 按 prompt 返回文本或抛错。
 * @returns hooks 与调用记录。
 */
function stub(handler: (prompt: string, options: WorkflowAgentOptions) => Promise<string> | string): {
  readonly hooks: WorkflowHooks
  readonly calls: Array<{ prompt: string; options: WorkflowAgentOptions }>
} {
  const calls: Array<{ prompt: string; options: WorkflowAgentOptions }> = []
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
 * 让出若干轮微任务。
 * @param rounds - 轮数。
 */
async function tick(rounds = 3): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setImmediate(resolve))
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
    { timeoutMs: 2_000 },
  )
  await tick()
  assert.equal(record.calls.length, 3)
  assert.equal(maxActive, 3)
  for (const release of releases.splice(0)) release()
  const outcome = await pending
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
  assert.equal(outcome.ok, false)
  if (outcome.ok) return
  assert.equal(outcome.errorKind, 'script')
  assert.match(outcome.error, /boom: done:first/)
  assert.equal(outcome.agents.length, 1)
  assert.equal(outcome.agents[0]?.result, 'done:first')
  assert.equal(outcome.agents[0]?.error, undefined)
})

test('6) agent 失败会 reject；未捕获时脚本失败，之前完成的结果仍在', async () => {
  const outcome = await runWorkflowScript(
    "await agent('ok'); await agent('bad')",
    stub((prompt) => {
      if (prompt === 'bad') throw new Error('subagent exploded')
      return `done:${prompt}`
    }).hooks,
  )
  assert.equal(outcome.ok, false)
  if (outcome.ok) return
  assert.match(outcome.error, /agent .*failed: subagent exploded/)
  assert.deepEqual(outcome.agents.map((agent) => `${agent.prompt}:${agent.result ?? agent.error}`), [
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

test('8) 异步超时：错误类型为 timeout，且中止信号交给生产方', async () => {
  const record = stub(async () => {
    await new Promise(() => {})
    return 'never'
  })
  const outcome = await runWorkflowScript('await agent(' + "'slow'" + ')', record.hooks, { timeoutMs: 30 })
  assert.equal(outcome.ok, false)
  if (outcome.ok) return
  assert.equal(outcome.errorKind, 'timeout')
  assert.match(outcome.error, /timed out after 30ms/)
  assert.equal(outcome.agents.length, 1)
})

test('9) 同步死循环也被 vm timeout 拦住', async () => {
  const outcome = await runWorkflowScript('while (true) {}', stub(() => 'x').hooks, { timeoutMs: 30 })
  assert.equal(outcome.ok, false)
  if (outcome.ok) return
  assert.equal(outcome.errorKind, 'timeout')
})

test('10) vm 隔离：没有 require/process/fetch；动态 eval 被禁止', async () => {
  const names = await runWorkflowScript(
    "return { require: typeof require, process: typeof process, fetch: typeof fetch, module: typeof module }",
    stub(() => 'x').hooks,
  )
  assert.equal(names.ok, true)
  if (!names.ok) return
  assert.deepEqual(names.result, { require: 'undefined', process: 'undefined', fetch: 'undefined', module: 'undefined' })

  const evalOutcome = await runWorkflowScript("return eval('1 + 1')", stub(() => 'x').hooks)
  assert.equal(evalOutcome.ok, false)
  if (evalOutcome.ok) return
  assert.equal(evalOutcome.errorKind, 'script')
})

test('11) 返回值必须可 JSON 序列化；undefined 归一成 null', async () => {
  const bigint = await runWorkflowScript('return 10n', stub(() => 'x').hooks)
  assert.equal(bigint.ok, false)
  if (bigint.ok) return
  assert.equal(bigint.errorKind, 'invalid-result')

  const circular = await runWorkflowScript("const a = {}; a.self = a; return a", stub(() => 'x').hooks)
  assert.equal(circular.ok, false)
  if (circular.ok) return
  assert.equal(circular.errorKind, 'invalid-result')

  const empty = await runWorkflowScript('const x = 1', stub(() => 'x').hooks)
  assert.equal(empty.ok, true)
  if (!empty.ok) return
  assert.equal(empty.result, null)
})

test('12) 长度上限与非法 hook 用法都明确失败', async () => {
  const tooLong = await runWorkflowScript('return 1', stub(() => 'x').hooks, { maxScriptLength: 4 })
  assert.equal(tooLong.ok, false)
  if (tooLong.ok) return
  assert.equal(tooLong.errorKind, 'invalid-script')

  const badParallel = await runWorkflowScript('return await parallel([1])', stub(() => 'x').hooks)
  assert.equal(badParallel.ok, false)
  if (badParallel.ok) return
  assert.match(badParallel.error, /parallel\(\) expects an array of functions/)

  const badAgent = await runWorkflowScript("return await agent('x', { unknown: 1 })", stub(() => 'x').hooks)
  assert.equal(badAgent.ok, false)
  if (badAgent.ok) return
  assert.match(badAgent.error, /unknown field "unknown"/)
})

test('13) parallel 中的 agent 失败会让整个脚本失败，不静默吞', async () => {
  const outcome = await runWorkflowScript(
    "return await parallel([() => agent('ok'), () => agent('bad')])",
    stub((prompt) => {
      if (prompt === 'bad') throw new Error('bad subagent')
      return 'fine'
    }).hooks,
  )
  assert.equal(outcome.ok, false)
  if (outcome.ok) return
  assert.equal(outcome.errorKind, 'script')
  assert.match(outcome.error, /bad subagent/)
  assert.equal(outcome.agents.length, 2)
  assert.equal(outcome.agents.find((agent) => agent.prompt === 'ok')?.result, 'fine')
})
