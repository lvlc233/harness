/**
 * `workflow` 工具契约（fake subagents / 注入审批，不跑真实模型）：
 *
 * 审批拒绝与无通道零执行、成功结果包络、agent 失败与脚本错误的 isError 语义、
 * 超时中断 subagent、vm 隔离面与输入校验。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import type { Agent } from '@new-harness/agent'
import { mountWorkflowTool } from '../src/tool.ts'
import type { WorkflowToolOptions } from '../src/tool.ts'

/** 一次 fake activation 的观察面。 */
interface FakeSubagents {
  readonly starts: Array<{ prompt: string; label?: string; provider?: string }>;
  readonly interrupts: () => number;
  readonly disposes: () => number;
  readonly service: NonNullable<WorkflowToolOptions['subagents']>;
}

/**
 * 造一个 fake subagents 服务。
 * @param handler - 按 prompt 返回文本或抛错；省略时返回 `done:<prompt>`。
 * @param rejectOnInterrupt - 是否让 interrupt() 拒绝未完成的结果。
 * @returns 观察面与服务。
 */
function fakeSubagents(
  handler: (prompt: string) => Promise<string> | string = (prompt) => `done:${prompt}`,
  rejectOnInterrupt = false,
): FakeSubagents {
  const starts: Array<{ prompt: string; label?: string; provider?: string }> = []
  let interrupts = 0
  let disposes = 0
  const service = {
    async startActivation(options: {
      readonly prompt: string
      readonly label?: string
      readonly route?: { readonly provider?: string }
    }) {
      starts.push({
        prompt: options.prompt,
        ...(options.label === undefined ? {} : { label: options.label }),
        ...(options.route?.provider === undefined ? {} : { provider: options.route.provider }),
      })
      let rejectResult: ((error: Error) => void) | undefined
      const result = new Promise<{ content: string }>((resolve, reject) => {
        rejectResult = reject
        void Promise.resolve()
          .then(() => handler(options.prompt))
          .then((content) => resolve({ content }), (error: unknown) => reject(error instanceof Error ? error : new Error(String(error))))
      })
      return {
        result: rejectOnInterrupt
          ? new Promise<{ content: string }>((_resolve, reject) => {
            rejectResult = reject
          })
          : result,
        interrupt(): void {
          interrupts += 1
          if (rejectOnInterrupt) rejectResult?.(new Error('interrupted'))
        },
        async dispose(): Promise<void> {
          disposes += 1
        },
      }
    },
  }
  return { starts, service, interrupts: () => interrupts, disposes: () => disposes }
}

/** 测试宿主。 */
interface Host {
  readonly ctx: Context
  readonly run: (script: string, agent?: Agent) => Promise<{
    readonly content: string
    readonly isError: boolean
    readonly payload: Record<string, unknown>
  }>
}

/**
 * 起一个只有 tools 的 context 并挂 workflow 工具。
 * @param options - 工具选项。
 * @returns 宿主。
 */
async function boot(options: Partial<WorkflowToolOptions>): Promise<Host> {
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  mountWorkflowTool(ctx, { cwd: '/tmp/workflow', ...options })
  return {
    ctx,
    run: async (script, agent = { sessionId: 's1' } as Agent) => {
      const execution = await ctx.tools.execute([{
        callId: 'c1',
        name: 'workflow',
        arguments: JSON.stringify({ script }),
      }], { agent })
      const result = execution.results[0]!
      let payload: Record<string, unknown> = {}
      if (result.content.trimStart().startsWith('{')) {
        payload = JSON.parse(result.content) as Record<string, unknown>
      }
      return {
        content: result.content,
        isError: result.isError === true,
        payload,
      }
    },
  }
}

test('1) 审批拒绝：零执行、isError，原样告知', async () => {
  const fake = fakeSubagents()
  let approved: string | undefined
  const host = await boot({
    subagents: fake.service,
    approve: (request) => {
      approved = request.command
      return false
    },
  })
  const result = await host.run("return await agent('x')")
  assert.equal(result.isError, true)
  assert.match(result.content, /workflow rejected by policy/)
  assert.equal(approved, "return await agent('x')")
  assert.equal(fake.starts.length, 0)
})

test('2) 没有审批通道：失败关闭，不创建 vm、不启动 subagent', async () => {
  const fake = fakeSubagents()
  const host = await boot({ subagents: fake.service })
  const result = await host.run("return await agent('x')")
  assert.equal(result.isError, true)
  assert.match(result.content, /no approval provider mounted/)
  assert.equal(fake.starts.length, 0)
})

test('3) 审批通过：脚本返回值、phase/log 与 agent 记录都随结果返回', async () => {
  const fake = fakeSubagents((prompt) => `reply:${prompt}`)
  const host = await boot({ subagents: fake.service, approve: () => true })
  const result = await host.run(`
    phase('collect')
    log('starting')
    const values = await parallel([() => agent('a', { label: 'A' }), () => agent('b')])
    return { values, count: values.length }
  `)
  assert.equal(result.isError, false)
  assert.deepEqual(result.payload.result, { values: ['reply:a', 'reply:b'], count: 2 })
  assert.equal(result.payload.agentsStarted, 2)
  assert.deepEqual((result.payload.phases as Array<{ name: string }>).map((phase) => phase.name), ['collect'])
  assert.equal((result.payload.logs as Array<{ message: string }>)[0]?.message, 'starting')
  assert.equal((result.payload.agents as Array<{ result: string }>)[0]?.result, 'reply:a')
  assert.deepEqual(fake.starts.map((start) => start.prompt), ['a', 'b'])
  assert.deepEqual(fake.starts.map((start) => start.label), ['A', 'b'])
})

test('4) agent 失败：工具 isError，已完成的结果保留，失败原因明确', async () => {
  const fake = fakeSubagents((prompt) => {
    if (prompt === 'bad') throw new Error('subagent exploded')
    return `done:${prompt}`
  })
  const host = await boot({ subagents: fake.service, approve: () => true })
  const result = await host.run("await agent('ok'); await agent('bad')")
  assert.equal(result.isError, true)
  assert.match(result.content, /agent .*failed: subagent exploded/)
  const agents = result.payload.agents as Array<{ prompt: string; result?: string; error?: string }>
  assert.equal(agents[0]?.result, 'done:ok')
  assert.match(agents[1]?.error ?? '', /subagent exploded/)
  assert.equal(result.payload.agentsStarted, 2)
})

test('5) 脚本错误：isError，errorKind=script，已完成结果保留', async () => {
  const fake = fakeSubagents()
  const host = await boot({ subagents: fake.service, approve: () => true })
  const result = await host.run("await agent('first'); throw new Error('boom')")
  assert.equal(result.isError, true)
  assert.equal(result.payload.errorKind, 'script')
  assert.match(String(result.payload.error), /boom/)
  assert.equal((result.payload.agents as Array<{ result: string }>)[0]?.result, 'done:first')
})

test('6) 超时：isError、errorKind=timeout，并中断/释放已启动的 subagent', async () => {
  const fake = fakeSubagents(undefined, true)
  // 子进程启动本身要几百毫秒，超时值必须大于启动时间才能覆盖“agent 已启动后被 kill”。
  const host = await boot({ subagents: fake.service, approve: () => true, timeoutMs: 2_000 })
  const started = Date.now()
  const result = await host.run("await agent('slow')")
  assert.equal(result.isError, true)
  assert.equal(result.payload.errorKind, 'timeout')
  assert.match(String(result.payload.error), /timed out after 2000ms/)
  assert.ok(Date.now() - started < 10_000, 'the timeout did not return promptly')
  // 超时信号交给工具层：interrupt 与 dispose 都会被调用。
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(fake.interrupts(), 1)
  assert.equal(fake.disposes(), 1)
})

test('7) 输入校验：缺 script 时不询问审批', async () => {
  const fake = fakeSubagents()
  let approveCalls = 0
  const host = await boot({
    subagents: fake.service,
    approve: () => {
      approveCalls += 1
      return true
    },
  })
  const execution = await host.ctx.tools.execute([{ callId: 'c1', name: 'workflow', arguments: '{}' }], {
    agent: { sessionId: 's1' } as Agent,
  })
  assert.equal(execution.results[0]?.isError, true)
  assert.match(execution.results[0]?.content ?? '', /script must be a non-empty string/)
  assert.equal(approveCalls, 0)
})

test('8) vm 隔离面：工具执行时脚本看不到 process/require/fetch', async () => {
  const host = await boot({ subagents: fakeSubagents().service, approve: () => true })
  const result = await host.run("return { process: typeof process, require: typeof require, fetch: typeof fetch }")
  assert.equal(result.isError, false)
  assert.deepEqual(result.payload.result, { process: 'undefined', require: 'undefined', fetch: 'undefined' })
})

test('9) 缺少父 agent 或 subagents 服务时失败关闭', async () => {
  const withoutAgent = await boot({ subagents: fakeSubagents().service, approve: () => true })
  const execution = await withoutAgent.ctx.tools.execute([{
    callId: 'c1',
    name: 'workflow',
    arguments: JSON.stringify({ script: 'return 1' }),
  }])
  assert.equal(execution.results[0]?.isError, true)
  assert.match(execution.results[0]?.content ?? '', /must run from an agent context/)

  const withoutSubagents = await boot({ approve: () => true })
  const noService = await withoutSubagents.run('return 1')
  assert.equal(noService.isError, true)
  assert.match(noService.content, /requires the subagent service/)
})
