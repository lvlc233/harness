/**
 * 定时器的契约测试：到点投递、取消、列表与非法延迟。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import type { Agent, AgentDriver, AgentDriverHost, AgentHandle } from '@new-harness/agent'
import ToolRegistry from '@new-harness/tools'
import { mountScheduleTools } from '../src/index.ts'

/** 记录收到的输入并回到 idle 的 driver。 */
class RecordingDriver implements AgentDriver {
  /** 收到的输入文本。 */
  readonly inputs: string[] = []

  /**
   * @param _agent - 只读视图。
   * @param host - 取输入与上报空闲。
   */
  start(_agent: Agent, host: AgentDriverHost): void {
    void this.#run(host)
  }

  async #run(host: AgentDriverHost): Promise<void> {
    for (;;) {
      let entry
      try {
        entry = await host.take()
      } catch {
        return
      }
      this.inputs.push(entry.content)
      host.idle()
    }
  }
}

/**
 * 建 agent、tools 与定时工具。
 * @returns context、driver 与执行器。
 */
async function boot() {
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  await ctx.use(ToolRegistry)
  const driver = new RecordingDriver()
  ctx.agents.registerDriver(() => driver)
  const agent = await ctx.agents.create({})
  mountScheduleTools(ctx, { agent })
  const run = async (name: string, input: unknown) => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name, arguments: JSON.stringify(input) },
    ])
    return execution.results[0]!
  }
  return { ctx, driver, run }
}

/**
 * 等条件成立。
 * @param predicate - 条件。
 * @param timeoutMs - 超时。
 */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('1) 到点把 prompt 投递给 agent，列表清空', async () => {
  const { ctx, driver, run } = await boot()
  const created = await run('schedule_create', { prompt: 'REMINDER', afterSeconds: 0.15 })
  assert.equal(created.isError, false)
  assert.match(created.content, /schedule-1/)
  await waitFor(() => driver.inputs.includes('REMINDER'))
  const list = await run('schedule_list', {})
  assert.equal(list.content, '(no pending schedules)')
  await ctx.fiber.dispose()
})

test('2) 取消后不再投递', async () => {
  const { ctx, driver, run } = await boot()
  await run('schedule_create', { prompt: 'CANCELLED', afterSeconds: 0.2 })
  const cancelled = await run('schedule_cancel', { id: 'schedule-1' })
  assert.match(cancelled.content, /cancelled/)
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.deepEqual(driver.inputs, [])
  await ctx.fiber.dispose()
})

test('3) 非法延迟与未知 id 报错', async () => {
  const { ctx, run } = await boot()
  assert.equal((await run('schedule_create', { prompt: 'x', afterSeconds: 0 })).isError, true)
  assert.equal((await run('schedule_cancel', { id: 'missing' })).isError, true)
  await ctx.fiber.dispose()
})

test('4) 投递失败不静默消失，schedule_list 能看到错误', async () => {
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  const agent = {
    send() {
      throw new Error('agent disposed')
    },
  } as unknown as AgentHandle
  mountScheduleTools(ctx, { agent })
  const run = async (name: string, input: unknown) => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name, arguments: JSON.stringify(input) },
    ])
    return execution.results[0]!
  }

  await run('schedule_create', { prompt: 'LOST', afterSeconds: 0.1 })
  await new Promise((resolve) => setTimeout(resolve, 200))
  const list = await run('schedule_list', {})
  assert.match(list.content, /LOST/)
  assert.match(list.content, /agent disposed/)
  await ctx.fiber.dispose()
})
