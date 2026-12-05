/**
 * team / workflow_steps 工具的契约测试：波次、依赖注入、结果顺序、参数校验，
 * 以及工具返回后释放全部 activation。
 *
 * 子 agent 由真实 AgentRegistry 创建，结果由测试里的 stub provider 手动结算；
 * 不调用模型，也不用固定 sleep 推断波次。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import type { Agent, AgentDriver, AgentDriverHost } from '@new-harness/agent'
import ToolRegistry from '@new-harness/tools'
import AgentRelationRegistry from '@new-harness/agent-relation'
import SubagentRuntime from '@new-harness/subagent'
import type {
  SubagentProvider,
  SubagentProviderRequest,
  SubagentProviderRun,
  SubagentResult,
} from '@new-harness/subagent'
import TeamTools from '../src/index.ts'

/** 空驱动：消费输入后回到 idle。 */
class EchoDriver implements AgentDriver {
  /**
   * @param _agent - 只读视图。
   * @param host - 取输入与上报空闲。
   */
  start(_agent: Agent, host: AgentDriverHost): void {
    void this.#run(host)
  }

  async #run(host: AgentDriverHost): Promise<void> {
    for (;;) {
      try {
        await host.take()
      } catch {
        return
      }
      host.idle()
    }
  }
}

/** 已启动、等待测试结算的一次子执行。 */
interface PendingRun {
  /** 结算这次执行并给出结果文本。 */
  readonly resolve: (content: string) => void
}

/**
 * stub provider：每次 start 建一个真实子 agent，结果立即或手动结算。
 * 手动模式用于验证波次：结果未结算前 provider 不会自己推进。
 */
class StubProvider implements SubagentProvider {
  readonly name = 'stub'
  /** 每次 start 收到的 prompt，按启动顺序。 */
  readonly prompts: string[] = []
  /** 已启动未结算的执行，按启动顺序。 */
  readonly runs: PendingRun[] = []
  /** 设置后每次 start 立即按该函数结算。 */
  instant: ((prompt: string) => string) | undefined
  /** 等启动数量的等待者。 */
  #startWaiters: Array<{ count: number; resolve(): void }> = []
  private readonly ctx: Context

  /**
   * @param ctx - 创建子 agent 用的 context。
   */
  constructor(ctx: Context) {
    this.ctx = ctx
  }

  /**
   * @param request - 父 agent 与任务文本。
   * @returns 子 agent 句柄与结果。
   */
  async start(request: SubagentProviderRequest): Promise<SubagentProviderRun> {
    const child = await this.ctx.agents.create({})
    this.prompts.push(request.prompt)
    this.#notifyStarts()
    if (this.instant !== undefined) {
      const content = this.instant(request.prompt)
      return { child, result: Promise.resolve({ childId: child.agent.id, content }) }
    }
    const result = new Promise<SubagentResult>((resolve) => {
      this.runs.push({ resolve: (content) => resolve({ childId: child.agent.id, content }) })
    })
    return { child, result }
  }

  /**
   * 等累计启动次数达到 count。
   * @param count - 目标启动次数。
   */
  async waitForStarts(count: number): Promise<void> {
    if (this.prompts.length >= count) return
    await new Promise<void>((resolve) => {
      this.#startWaiters.push({ count, resolve })
    })
  }

  /**
   * 结算第 index 次启动的子执行。
   * @param index - 启动顺序下标。
   * @param content - 结果文本。
   */
  settle(index: number, content: string): void {
    const run = this.runs[index]
    if (run === undefined) throw new Error(`no pending run at index ${index}`)
    run.resolve(content)
  }

  /** 唤醒已经满足次数的等待者。 */
  #notifyStarts(): void {
    const ready = this.#startWaiters.filter((waiter) => this.prompts.length >= waiter.count)
    for (const waiter of ready) {
      this.#startWaiters.splice(this.#startWaiters.indexOf(waiter), 1)
      waiter.resolve()
    }
  }
}

/** 已建立的 activation 计数等待面。 */
interface ActivationCounter {
  /**
   * 等累计 activation 建立次数达到 count。
   * @param count - 目标次数。
   */
  wait(count: number): Promise<void>
}

/** boot 之后的观察面。 */
interface Booted {
  /** 挂好 agents/tools/relations/subagents/team 的 context。 */
  readonly ctx: Context
  /** 结果由测试结算的 stub provider。 */
  readonly provider: StubProvider
  /** activation 建立计数。 */
  readonly activations: ActivationCounter
}

/**
 * 给等待加存活上限：语义断言仍由被等的 promise 决定；超时只避免把死锁拖成挂起。
 * @param promise - 被等的 promise。
 * @param label - 超时信息里描述在等什么。
 * @param ms - 上限毫秒数。
 * @returns 原 promise 的结果。
 */
function within<T>(promise: Promise<T>, label: string, ms = 2000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms)
    timer.unref()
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
 * 挂载 team/workflow_steps 并用真实的子 agent 运行时支撑它们。
 * @returns context、stub provider 与 activation 计数。
 */
async function boot(): Promise<Booted> {
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  await ctx.use(ToolRegistry)
  await ctx.use(AgentRelationRegistry)
  await ctx.use(SubagentRuntime)
  await ctx.use(TeamTools)
  ctx.agents.registerDriver(() => new EchoDriver())
  const provider = new StubProvider(ctx)
  ctx.subagents.registerProvider(provider)

  let started = 0
  const waiters: Array<{ count: number; resolve(): void }> = []
  ctx.on('subagent/started', () => {
    started += 1
    const ready = waiters.filter((waiter) => started >= waiter.count)
    for (const waiter of ready) {
      waiters.splice(waiters.indexOf(waiter), 1)
      waiter.resolve()
    }
  })
  const activations: ActivationCounter = {
    wait(count) {
      if (started >= count) return Promise.resolve()
      return new Promise<void>((resolve) => {
        waiters.push({ count, resolve })
      })
    },
  }
  return { ctx, provider, activations }
}

/**
 * 发一条工具调用。
 * @param ctx - 已启动的 context。
 * @param name - 工具名。
 * @param input - 模型给的参数。
 * @param parent - 调用方 agent；省略时不带调用方。
 * @returns 第一个调用结果。
 */
async function call(
  ctx: Context,
  name: string,
  input: unknown,
  parent?: Agent,
) {
  const execution = await ctx.tools.execute(
    [{ callId: 'call-1', name, arguments: JSON.stringify(input) }],
    parent === undefined ? {} : { agent: parent },
  )
  const result = execution.results[0]
  assert.ok(result, 'tool execution should return one result')
  return result
}

test('1) team：无依赖任务同波次启动，结果按输入顺序返回，依赖任务等依赖结算后启动', async (t) => {
  const { ctx, provider, activations } = await boot()
  const parent = await ctx.agents.create({})
  t.after(async () => {
    await parent.dispose()
    await ctx.fiber.dispose()
  })

  const execution = ctx.tools.execute(
    [{
      callId: 'call-1',
      name: 'team',
      arguments: JSON.stringify({
        tasks: [
          { id: 'alpha', prompt: 'alpha' },
          { id: 'beta', prompt: 'beta' },
          { id: 'gamma', prompt: 'gamma', dependsOn: ['alpha'] },
        ],
      }),
    }],
    { agent: parent.agent },
  )

  // 两条无依赖任务先启动；此时它们的 result 都还没结算。
  await within(provider.waitForStarts(2), '两个无依赖任务同波次启动')
  await within(activations.wait(2), '两次 activation 建立')
  assert.deepEqual(provider.prompts, ['alpha', 'beta'])
  assert.equal(ctx.subagents.childrenOf(parent.agent.id).length, 2)
  assert.equal(provider.prompts.length, 2, '依赖任务不应在第一波启动')

  // 逆序结算，证明输出顺序跟输入走而不是跟结算顺序走。
  provider.settle(1, 'B')
  provider.settle(0, 'A')

  await within(provider.waitForStarts(3), '依赖任务在依赖结算后启动')
  const dependent = provider.prompts[2] ?? ''
  assert.match(dependent, /Dependency results:/)
  assert.match(dependent, /\[alpha\] A/)
  provider.settle(2, 'C')

  const result = (await execution).results[0]
  assert.ok(result)
  assert.equal(result.isError, false)
  assert.equal(result.content, '[1] A\n[2] B\n[3] C')
  assert.deepEqual(ctx.subagents.childrenOf(parent.agent.id), [])
})

test('2) team：dependsOn 指向不存在的 id 时返回 isError 并提到已知依赖', async (t) => {
  const { ctx } = await boot()
  const parent = await ctx.agents.create({})
  t.after(async () => {
    await parent.dispose()
    await ctx.fiber.dispose()
  })

  const result = await call(ctx, 'team', {
    tasks: [{ id: 'only', prompt: 'only', dependsOn: ['missing'] }],
  }, parent.agent)
  assert.equal(result.isError, true)
  assert.match(result.content, /known dependencies/)
})

test('3) team：环形 dependsOn 返回 dependency cycle', async (t) => {
  const { ctx } = await boot()
  const parent = await ctx.agents.create({})
  t.after(async () => {
    await parent.dispose()
    await ctx.fiber.dispose()
  })

  const result = await call(ctx, 'team', {
    tasks: [
      { id: 'a', prompt: 'a', dependsOn: ['b'] },
      { id: 'b', prompt: 'b', dependsOn: ['a'] },
    ],
  }, parent.agent)
  assert.equal(result.isError, true)
  assert.match(result.content, /dependency cycle/)
})

test('4) team：maxDepth 非法时返回 isError 并指出 maxDepth', async (t) => {
  const { ctx } = await boot()
  const parent = await ctx.agents.create({})
  t.after(async () => {
    await parent.dispose()
    await ctx.fiber.dispose()
  })

  for (const maxDepth of [-1, 1.5, '2']) {
    const result = await call(ctx, 'team', { tasks: [{ prompt: 'a' }], maxDepth }, parent.agent)
    assert.equal(result.isError, true, `maxDepth ${JSON.stringify(maxDepth)} should be rejected`)
    assert.match(result.content, /maxDepth/)
  }
})

test('5) team：没有调用方 agent 时返回 isError 并指出 calling agent', async (t) => {
  const { ctx } = await boot()
  t.after(() => ctx.fiber.dispose())

  const result = await call(ctx, 'team', { tasks: [{ prompt: 'a' }] })
  assert.equal(result.isError, true)
  assert.match(result.content, /calling agent/)
})

test('6) workflow_steps：字符串步骤按顺序执行，输出编号与步骤一致', async (t) => {
  const { ctx, provider } = await boot()
  const parent = await ctx.agents.create({})
  t.after(async () => {
    await parent.dispose()
    await ctx.fiber.dispose()
  })
  // 只回第一行：注入的依赖/上一步文本由工具拼进 prompt，不应进入结果正文。
  provider.instant = (prompt) => `out:${prompt.split('\n')[0]}`

  const result = await call(ctx, 'workflow_steps', { steps: ['one', 'two', 'three'] }, parent.agent)
  assert.equal(result.isError, false)
  assert.deepEqual(provider.prompts, ['one', 'two', 'three'])
  assert.equal(result.content, '[1] out:one\n[2] out:two\n[3] out:three')
  assert.deepEqual(ctx.subagents.childrenOf(parent.agent.id), [])
})

test('7) workflow_steps：carry 为 true 时下一步 prompt 带上一步结果', async (t) => {
  const { ctx, provider } = await boot()
  const parent = await ctx.agents.create({})
  t.after(async () => {
    await parent.dispose()
    await ctx.fiber.dispose()
  })
  // 只回第一行：注入的依赖/上一步文本由工具拼进 prompt，不应进入结果正文。
  provider.instant = (prompt) => `out:${prompt.split('\n')[0]}`

  const result = await call(ctx, 'workflow_steps', { steps: ['one', 'two'], carry: true }, parent.agent)
  assert.equal(result.isError, false)
  assert.equal(provider.prompts[0], 'one')
  assert.match(provider.prompts[1] ?? '', /Previous result:/)
  assert.match(provider.prompts[1] ?? '', /out:one/)
  assert.equal(result.content, '[1] out:one\n[2] out:two')
})

test('8) workflow_steps：步骤对象按 dependsOn 注入依赖结果', async (t) => {
  const { ctx, provider } = await boot()
  const parent = await ctx.agents.create({})
  t.after(async () => {
    await parent.dispose()
    await ctx.fiber.dispose()
  })
  // 只回第一行：注入的依赖/上一步文本由工具拼进 prompt，不应进入结果正文。
  provider.instant = (prompt) => `out:${prompt.split('\n')[0]}`

  const result = await call(ctx, 'workflow_steps', {
    steps: [
      { id: 'a', prompt: 'alpha' },
      { id: 'b', prompt: 'beta', dependsOn: ['a'] },
    ],
  }, parent.agent)
  assert.equal(result.isError, false)
  assert.equal(provider.prompts[1], 'beta\n\nDependency results:\n[a] out:alpha')
  assert.equal(result.content, '[1] out:alpha\n[2] out:beta')
})

test('9) workflow_steps：环形依赖返回 dependency cycle 且不启动任何子执行', async (t) => {
  const { ctx, provider } = await boot()
  const parent = await ctx.agents.create({})
  t.after(async () => {
    await parent.dispose()
    await ctx.fiber.dispose()
  })
  // 只回第一行：注入的依赖/上一步文本由工具拼进 prompt，不应进入结果正文。
  provider.instant = (prompt) => `out:${prompt.split('\n')[0]}`

  const result = await call(ctx, 'workflow_steps', {
    steps: [
      { id: 'a', prompt: 'a', dependsOn: ['b'] },
      { id: 'b', prompt: 'b', dependsOn: ['a'] },
    ],
  }, parent.agent)
  assert.equal(result.isError, true)
  assert.match(result.content, /dependency cycle/)
  assert.deepEqual(provider.prompts, [])
})

test('10) 工具返回后释放全部 activation', async (t) => {
  const { ctx, provider } = await boot()
  const parent = await ctx.agents.create({})
  t.after(async () => {
    await parent.dispose()
    await ctx.fiber.dispose()
  })
  // 只回第一行：注入的依赖/上一步文本由工具拼进 prompt，不应进入结果正文。
  provider.instant = (prompt) => `out:${prompt.split('\n')[0]}`

  await call(ctx, 'team', { tasks: [{ prompt: 'a' }, { prompt: 'b' }] }, parent.agent)
  assert.deepEqual(ctx.subagents.childrenOf(parent.agent.id), [])
  assert.deepEqual(ctx.subagents.list(), [])

  await call(ctx, 'workflow_steps', { steps: ['one', 'two'] }, parent.agent)
  assert.deepEqual(ctx.subagents.childrenOf(parent.agent.id), [])
  assert.deepEqual(ctx.subagents.list(), [])
})
